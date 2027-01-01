import { signal } from "nsh";
import { api, type BackupCreateResult } from "../api";
import { maintenanceErrorText } from "../maintenanceErrors";
import { lang, present, remote, t as l } from "../session";
import { Button, Footer, Group, Hint, Label, Modal, Setting } from "../ui/Controls";
import { action } from "../useResource";
import { KeyBackup } from "./KeyBackup";
import { VerifyBackup } from "./VerifyBackup";

export function FullBackup() {
  return (
    <Group rows>
      {remote() ? (
        <KeyBackup />
      ) : (
        <Setting
          title={l("数据库备份", "Database backup")}
          detail={l(
            "保存文字记录和整理设置，方便迁移到服务器。",
            "Save text records and summary settings to move them to a server.",
          )}
        >
          <Button id="database-backup" label={l("备份…", "Back up…")} onPress={() => present(() => <DataBackup />)} />
        </Setting>
      )}
      <VerifyBackup />
    </Group>
  );
}
function DataBackup() {
  const parent = signal<string>(),
    saved = signal<BackupCreateResult>(),
    pick = action(),
    save = action();
  const busy = () => pick.busy() || save.busy();
  function choose() {
    save.clear();
    void pick.run(api.pickBackupDestination, (path) => {
      if (path) {
        parent.set(path);
        saved.set(undefined);
      }
    });
  }
  function backup() {
    if (!parent() || busy()) return;
    pick.clear();
    saved.set(undefined);
    void save.run(() => api.createBackup(parent()!), saved.set);
  }
  return (
    <Modal
      title={l("数据库备份", "Database backup")}
      busy={busy()}
      footer={
        <Footer disabled={busy()} label={l("关闭", "Close")}>
          <Button
            id="create-backup"
            label={save.busy() ? l("正在备份…", "Backing up…") : l("备份", "Back up")}
            kind="primary"
            disabled={!parent() || busy() || !!saved()}
            onPress={backup}
          />
        </Footer>
      }
    >
      <Hint>
        {l(
          "数据库备份包含加密的文字记录和整理设置。要一起保存录音和截图，请使用「通用 → 自动备份」。密钥请单独保管。",
          "This backup contains encrypted text records and summary settings. To include recordings and screenshots, use General → Automatic backup. Keep your keys separately.",
        )}
      </Hint>
      <Setting title={parent()?.split(/[\\/]/).filter(Boolean).at(-1) ?? ""}>
        <Button
          id="choose-destination"
          label={l("选择保存位置…", "Choose save location…")}
          disabled={busy()}
          onPress={choose}
        />
      </Setting>
      {saved() ? (
        <>
          <Label>
            {l(
              `备份完成，共 ${saved()!.records.toLocaleString(lang())} 条文字记录。`,
              `Backup finished with ${saved()!.records.toLocaleString(lang())} text records.`,
            )}
          </Label>
          <Hint>{saved()?.path}</Hint>
        </>
      ) : null}
      {save.error() || pick.error() ? (
        <Hint danger>{maintenanceErrorText(save.error() ?? pick.error(), lang())}</Hint>
      ) : null}
    </Modal>
  );
}
