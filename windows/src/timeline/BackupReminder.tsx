import { settingsMemory } from "../settings/memory";
import { api } from "../api";
import { invoke, onMac } from "../bridge";
import { preference, remember } from "../appearance";
import { lang, settings, t } from "../session";
import { backupErrorText } from "../settings/backupError";
import { Button, Hint, Icon, Label, Row, Stack } from "../ui/Controls";
import { action, read } from "../useResource";
import { backupDue, notBackedUp, snoozeUntil } from "./notice";

const key = "tacit.backupSnoozedUntil";
export function BackupReminder(p: { records?: number }) {
  const due = () => backupDue(p.records, Number(preference(key)) || 0);
  const state = read(api.incrementalBackupStatus, { enabled: due, interval: 600000 }),
    job = action();
  function start() {
    void job.run(
      async () => {
        const folder = onMac()
          ? (await invoke<{ path: string } | null>("mac_backup_folder", { kind: "folder" }))?.path
          : await api.pickBackupDestination();
        if (!folder) return false;
        await api.saveIncrementalBackup(folder);
        return true;
      },
      (started) => {
        if (started) {
          settingsMemory().backupKeyHint.set(true);
          settings("general", { page: "backup" });
        }
      },
    );
  }
  return (
    <>
      {due() && !state.error() && state.value() === null ? (
        <Stack>
          <Row wrap>
            <Icon name="database" />
            <Label flex={1}>
              {notBackedUp(p.records!, lang()) +
                t(
                  "。将加密备份文字、录音和截图，包括私密记录。",
                  ". Backups encrypt text, recordings and screenshots, including private records.",
                )}
            </Label>
            <Button
              id="snooze-backup"
              kind="quiet"
              label={t("以后再说", "Not now")}
              onPress={() => remember(key, String(snoozeUntil()))}
              disabled={job.busy()}
            />
            <Button
              id="start-backup"
              kind="link"
              label={job.busy() ? t("正在备份…", "Backing up…") : t("开始备份", "Back up")}
              onPress={start}
              disabled={job.busy()}
            />
          </Row>
          {job.error() ? <Hint danger>{backupErrorText(job.error(), lang())}</Hint> : null}
        </Stack>
      ) : null}
    </>
  );
}
