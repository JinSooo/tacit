import { onMac, invoke } from "../bridge";
import { cleanup, signal } from "nsh";
import { api } from "../api";
import { maintenanceErrorText } from "../maintenanceErrors";
import { lang, remote, t } from "../session";
import { Button, Hint, Setting } from "../ui/Controls";
import { action } from "../useResource";
import { words } from "../words";
import { settingsMemory } from "./memory";

// The copy uses the host's protected clipboard path, never a rendered field.
export function KeyBackup() {
  const copied = signal(false),
    job = action(),
    w = words(lang()),
    memory = settingsMemory();
  let reset: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(reset));
  function copy() {
    clearTimeout(reset);
    copied.set(false);
    void job.run(
      async () => onMac() ? invoke("mac_copy_keys") : api.copySecret(await api.exportKeys()),
      () => {
        memory.backupKeyHint.set(false);
        copied.set(true);
        reset = setTimeout(() => copied.set(false), 1500);
      },
    );
  }
  return (
    <>
      <Setting
        title={remote() ? t("这台电脑的密钥备份", "Key backup on this computer") : t("密钥备份", "Key backup")}
        detail={t(
          "把完整密钥备份存进密码管理器。首次录音或首次删除谈话片段后，以及换机前，请重新复制。",
          "Save the full key backup in a password manager. Copy it again after your first recording, after your first segment deletion and before moving computers.",
        )}
      >
        <Button
          id="copy-backup-keys"
          disabled={job.busy()}
          label={job.busy() ? t("正在读取…", "Loading…") : copied() ? w.copied : w.copy}
          onPress={copy}
        />
      </Setting>
      {job.error() ? (
        <Hint danger>
          {job.error() === "bundle_incomplete"
            ? maintenanceErrorText("bundle_incomplete", lang())
            : t(
                "有密钥没读到，备份不完整，所以没有复制。可以到“数据与维护”复制诊断信息排查。",
                "Some keys couldn't be read, so nothing was copied. Copy diagnostics from Data & Maintenance to investigate.",
              )}
        </Hint>
      ) : null}
    </>
  );
}
