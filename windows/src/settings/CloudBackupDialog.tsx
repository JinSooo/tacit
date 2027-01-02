import { signal, View } from "nsh";
import type { CloudBackup } from "../api";
import { formatBytes } from "../i18n";
import { dismiss, lang as language, t as l } from "../session";
import { Button, Choose, Field, Footer, Hint, Modal, Setting } from "../ui/Controls";
import { action } from "../useResource";
import { BackupEstimate } from "./BackupSpace";
import { backupErrorText as errorText } from "./backupError";
import {
  backupPresets,
  buildCloudBackup,
  emptyBackupFields,
  type BackupFields,
  type BackupPreset,
} from "./backupProviders";

export function CloudBackupDialog(p: {
  restoring: boolean;
  verifyOnly?: boolean;
  submit: (config: CloudBackup) => Promise<void>;
  close?: () => void;
}) {
  const lang = language(),
    restoring = p.restoring,
    verifyOnly = p.verifyOnly;
  const service = signal<BackupPreset>("s3"),
    fields = signal(emptyBackupFields("s3"));
  const job = action(),
    failure = signal(""),
    profile = () => backupPresets[service()];
  const s3 = () => profile().provider === "s3";
  const names = {
    r2: "Cloudflare R2",
    b2: "Backblaze B2",
    infinicloud: "InfiniCLOUD",
    jianguoyun: l("坚果云", "Jianguoyun"),
    pan123: l("123 云盘", "123 Cloud Drive"),
    s3: l("自定义 S3", "Custom S3"),
    webdav: l("自定义 WebDAV", "Custom WebDAV"),
  };
  const close = p.close ?? dismiss;
  const title = verifyOnly
    ? l("选择云端备份", "Choose cloud backup")
    : restoring
      ? l("从云端恢复", "Restore from cloud")
      : l("备份到自己的云存储", "Back up to your storage");

  function field(key: keyof BackupFields, label: string, placeholder?: string) {
    return (
      <Setting title={label}>
        <Field
          label={label}
          id={"cloud-" + key}
          secret={key === "password" || (key === "username" && s3())}
          disabled={job.busy()}
          width={300}
          placeholder={placeholder}
          value={fields()[key]}
          change={(value) => {
            fields.update((prev) => ({ ...prev, [key]: value }));
            job.clear();
            failure.set("");
          }}
        />
      </Setting>
    );
  }
  function save() {
    if (job.busy()) return;
    const preset = service();
    const target = buildCloudBackup(preset, fields());
    if (typeof target === "string") {
      failure.set(
        {
          account: l(
            "请输入 32 位十六进制 Cloudflare 账号 ID。",
            "Enter the 32-character hexadecimal Cloudflare account ID.",
          ),
          region: l("请输入有效的区域，例如 us-west-004。", "Enter a valid region, such as us-west-004."),
          endpoint:
            preset === "jianguoyun"
              ? l(
                  "请输入坚果云的 WebDAV 地址或其子文件夹地址。",
                  "Enter the Jianguoyun WebDAV URL or a folder under it.",
                )
              : preset === "pan123"
                ? l(
                    "请输入 123 云盘的 WebDAV 地址或其子文件夹地址。",
                    "Enter the 123 Cloud Drive WebDAV URL or a folder under it.",
                  )
                : preset === "infinicloud"
                  ? l("请输入完整的个人 InfiniCLOUD WebDAV 地址。", "Enter your full personal InfiniCLOUD WebDAV URL.")
                  : errorText("backup_cloud_config", lang),
          bucket: l("请输入有效的 S3 存储桶名称。", "Enter a valid S3 bucket name."),
          credentials: l("请检查账号和密码或访问密钥。", "Check the username and password or access keys."),
        }[target],
      );
      return;
    }

    failure.set("");
    void job.run(() => p.submit(target), close);
  }
  return (
    <Modal
      title={title}
      width={560}
      close={close}
      busy={job.busy()}
      footer={
        <Footer cancel={close} disabled={job.busy()}>
          <Button
            kind="primary"
            id="cloud-submit"
            label={restoring ? l("读取恢复点", "List restore points") : l("开启并备份", "Enable and back up")}
            disabled={job.busy()}
            onPress={save}
          />
        </Footer>
      }
    >
      <Setting title={l("服务", "Service")}>
        <Choose
          id="cloud-service"
          label={l("服务", "Service")}
          value={service()}
          disabled={job.busy()}
          items={Object.entries(names).map(([value, title]) => ({ value, title }))}
          change={(value) => {
            service.set(value as BackupPreset);
            fields.set(emptyBackupFields(service()));
            job.clear();
            failure.set("");
          }}
        />
      </Setting>
      {service() === "r2" ? field("account", l("Cloudflare 账号 ID", "Cloudflare account ID")) : null}
      {service() !== "r2" && service() !== "b2"
        ? field(
            "endpoint",
            s3()
              ? l("服务地址", "Endpoint")
              : service() === "infinicloud"
                ? l("个人 WebDAV 地址", "Personal WebDAV URL")
                : l("文件夹地址", "Folder URL"),
            s3() ? "https://s3.us-east-1.amazonaws.com" : "https://example.com/dav/",
          )
        : null}
      {s3() ? field("bucket", l("存储桶", "Bucket")) : null}
      {s3() && service() !== "r2"
        ? field("region", l("区域", "Region"), service() === "b2" ? "us-west-004" : undefined)
        : null}
      {field("username", s3() ? "Access Key ID" : l("用户名", "Username"))}
      {field("password", s3() ? "Secret Access Key" : l("应用密码", "App password"))}
      {service() === "pan123" ? (
        <Hint>
          {l(
            "请先在 123 云盘开通 WebDAV 读写权益，并使用应用密码。",
            "Enable WebDAV read and write access in 123 Cloud Drive and use an app password.",
          )}
        </Hint>
      ) : null}
      {!restoring ? (
        <Each of={[service()]} key={(v) => v}>
          {(id) => {
            const { storageBytes, monthlyUploadBytes } = backupPresets[id()];
            return (
              <View style={{ gap: 6 }}>
                {storageBytes > 0 ? (
                  <Hint>
                    {l(
                      `参考容量 ${formatBytes(storageBytes, lang)}，请以服务商显示的额度为准。`,
                      `Storage reference · ${formatBytes(storageBytes, lang)}. Check your provider for your account quota.`,
                    )}
                  </Hint>
                ) : null}
                {monthlyUploadBytes > 0 ? (
                  <Hint>
                    {l(
                      `参考月上传额度 ${formatBytes(monthlyUploadBytes, lang)}，请以服务商显示的额度为准。`,
                      `Monthly upload reference · ${formatBytes(monthlyUploadBytes, lang)}. Check your provider for your account quota.`,
                    )}
                  </Hint>
                ) : null}
                <BackupEstimate
                  storageBytes={storageBytes}
                  monthlyUploadBytes={monthlyUploadBytes}
                  disabled={job.busy()}
                />
              </View>
            );
          }}
        </Each>
      ) : null}
      <Hint>
        {verifyOnly
          ? l(
              "先从云端读取恢复点列表，验证时才下载完整文字库，可能产生流量费。",
              "This lists cloud backups. The full text library downloads only when you choose Verify. Data charges may apply.",
            )
          : restoring
            ? l(
                "填写备份时用的存储地址和账号，再选择要恢复的日期。",
                "Enter the original storage address and account, then choose a backup by date.",
              )
            : l(
                "文字、录音和截图会先加密再上传，包括私密记录。云存储可能收费。请把密钥备份另存到密码管理器。",
                "Tacit encrypts text, recordings and screenshots before upload, including private records. Storage charges may apply. Keep the key backup in a password manager.",
              )}
      </Hint>
      {failure() || job.error() ? <Hint danger>{failure() || errorText(job.error(), lang)}</Hint> : null}
      {job.busy() ? (
        <Hint>{restoring ? l("正在读取恢复点…", "Reading restore points…") : l("正在备份…", "Backing up…")}</Hint>
      ) : null}
    </Modal>
  );
}
