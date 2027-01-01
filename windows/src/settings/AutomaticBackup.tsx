import { api, type IncrementalBackupState } from "../api";
import { formatDateTime } from "../dates";
import { changed, dismiss, lang, present, remote, t as l } from "../session";
import { Button, Failure, Group, Hint, Row, Setting } from "../ui/Controls";
import { action, read } from "../useResource";
import { backupErrorText } from "./backupError";
import { BackupEstimate, BackupSpace } from "./BackupSpace";
import { CloudBackupDialog } from "./CloudBackupDialog";
import { KeyBackup } from "./KeyBackup";
import { settingsMemory } from "./memory";
import { RestoreBackupDialog } from "./RestoreBackup";

export function BackupPage() {
  function show(verifyOnly: boolean) {
    present(() => (
      <RestoreBackupDialog
        verifyOnly={verifyOnly}
        close={(restored) => {
          dismiss();
          if (restored) changed(true);
        }}
      />
    ));
  }
  return (
    <>
      {!remote() ? <AutomaticBackup /> : null}
      <Group rows>
        <KeyBackup />
        {!remote() ? (
          <Setting title={l("验证与恢复", "Verify and restore")}>
            <Button id="verify-backup" label={l("验证…", "Verify…")} onPress={() => show(true)} />
            <Button id="restore-backup" label={l("恢复…", "Restore…")} onPress={() => show(false)} />
          </Setting>
        ) : null}
      </Group>
    </>
  );
}

function description(state?: IncrementalBackupState | null) {
  const last = state?.last,
    media = last?.media,
    records = last?.records.toLocaleString(lang() === "zh" ? "zh-CN" : "en-US");
  return [
    l(
      "选好位置或点「立即备份」就会开始。首次成功后每天自动备份。",
      "Choose a location or click “Back up now” to start. After the first backup, Tacit backs up daily.",
    ),
    l(
      "文字、录音和截图都会加密备份，也包括私密记录。",
      "Each backup encrypts text, recordings and screenshots, including private records.",
    ),
    state?.path,
    last &&
      l(
        `上次备份于 ${formatDateTime(last.created_at, lang())}，共 ${records} 条记录。`,
        `The last backup saved ${records} ${last.records === 1 ? "record" : "records"} on ${formatDateTime(last.created_at, lang())}.`,
      ),
    media &&
      l(
        `含 ${media.recordings} 段录音、${media.frames} 张截图。`,
        `Includes ${media.recordings} recordings and ${media.frames} screenshots.`,
      ),
    media?.pending &&
      l(
        `还有 ${media.pending} 段录音未备份完整，下次会自动重试。`,
        `${media.pending} incomplete recordings will be retried.`,
      ),
  ]
    .filter(Boolean)
    .join("\n");
}

function AutomaticBackup() {
  const backup = read(api.incrementalBackupStatus, { interval: 30000 }),
    memory = settingsMemory();
  const state = backup.value,
    job = action();
  function save(choose: boolean) {
    const fresh = !state();
    void job.run(async () => {
      try {
        const parent = choose ? await api.pickBackupDestination() : undefined;
        if (choose && !parent) return;
        const next = await api.saveIncrementalBackup(parent ?? undefined);
        state.set(next);
        if (fresh) memory.backupKeyHint.set(true);
      } finally {
        backup.reload();
      }
    });
  }
  function connect() {
    present(() => (
      <CloudBackupDialog
        restoring={false}
        submit={async (config) => {
          state.set(await api.saveIncrementalBackup(undefined, config));
          job.clear();
          backup.reload();
          memory.backupKeyHint.set(true);
        }}
      />
    ));
  }
  function disconnect() {
    void job.run(async () => {
      try {
        await api.disconnectCloudBackup();
      } finally {
        backup.reload();
      }
    });
  }
  function manage() {
    const target = state();
    if (!target || backup.error()) return;
    const current = () => !backup.error() && state()?.path === target.path && !!state()?.cloud === !!target.cloud;
    present(() => <BackupSpace path={target.path} current={current} />);
  }
  return (
    <Group>
      <Setting title={l("自动备份", "Automatic backup")} detail={description(state())} />
      <Row style={{ paddingBottom: 12 }} wrap>
        <Button
          id="backup-folder"
          label={l("本地文件夹…", "Local folder…")}
          disabled={job.busy()}
          onPress={() => save(true)}
        />
        <Button id="backup-cloud" label="S3 / WebDAV…" disabled={job.busy()} onPress={connect} />
        {state()?.cloud ? (
          <Button
            id="backup-disconnect"
            kind="quiet"
            label={l("停止云备份", "Stop cloud backups")}
            disabled={job.busy()}
            onPress={disconnect}
          />
        ) : null}
        {state() ? (
          <Button
            id="backup-now"
            label={l("立即备份", "Back up now")}
            disabled={job.busy()}
            onPress={() => save(false)}
          />
        ) : null}
      </Row>
      {job.busy() ? (
        <Hint>{l("正在备份…", "Backing up…")}</Hint>
      ) : job.error() || state()?.error ? (
        <Hint danger>{backupErrorText(job.error() ?? state()?.error, lang())}</Hint>
      ) : null}
      <Failure error={backup.error()} retry={backup.reload} />
      {state() === null && !backup.error() ? <BackupEstimate disabled={job.busy()} /> : null}
      {state() && !backup.error() ? (
        <Setting title={l("备份空间", "Backup space")}>
          <Button id="manage-space" label={l("管理空间…", "Manage space…")} disabled={job.busy()} onPress={manage} />
        </Setting>
      ) : null}
      {state()?.requires_cut_key ? (
        <Hint>
          {l(
            "你删过谈话片段。换机恢复时，请用首次删除后重新复制的完整密钥备份。",
            "To verify deleted conversation segments on a new computer, use the full key backup you copied after the first deletion.",
          )}
        </Hint>
      ) : memory.backupKeyHint() && state() ? (
        <Hint>
          {l(
            "请复制密钥备份并存入密码管理器。换电脑时需要用它恢复记录。",
            "Copy the key backup and save it in a password manager. You’ll need it to open the backup on a new computer.",
          )}
        </Hint>
      ) : null}
    </Group>
  );
}
