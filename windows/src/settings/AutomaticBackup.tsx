import { cleanup, signal } from "nsh";
import { invoke, listen, onMac } from "../bridge";
import { api, type IncrementalBackupState } from "../api";
import { formatDateTime } from "../dates";
import { changed, dismiss, lang, present, remote, t as l } from "../session";
import { Button, Failure, Footer, Group, Hint, Label, Modal, Row, Setting } from "../ui/Controls";
import { action, read } from "../useResource";
import { ArchiveSetting } from "./ArchiveSetting";
import { BackupDevices } from "./BackupDevices";
import { backupErrorText } from "./backupError";
import { BackupEstimate, BackupSpace } from "./BackupSpace";
import { CloudBackupDialog } from "./CloudBackupDialog";
import { DriveBackupDialog } from "./DriveBackupDialog";
import { KeyBackup } from "./KeyBackup";
import { settingsMemory } from "./memory";
import { RestoreBackupDialog } from "./RestoreBackup";

export function BackupPage() {
  const recovery = action(), revision = signal(0);
  const refresh = () => revision.update(n => n + 1);
  function show(verifyOnly: boolean) {
    if (onMac()) {
      void recovery.run(() => invoke("mac_backup_sheet", { sheet: verifyOnly ? "verify" : "restore" }));
      return;
    }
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
      {!remote() ? <AutomaticBackup refresh={refresh} revision={revision} /> : null}
      <BackupDevices revision={revision} />
      {!remote() ? (
        <Group rows>
          <KeyBackup />
          <Setting title={l("验证与恢复", "Verify and restore")}>
            <Button id="verify-backup" label={l("验证…", "Verify…")} onPress={() => show(true)} />
            <Button id="restore-backup" label={l("恢复…", "Restore…")} onPress={() => show(false)} />
          </Setting>
          {recovery.error() ? <Failure error={recovery.error()} /> : null}
        </Group>
      ) : null}
    </>
  );
}

function scope(state?: IncrementalBackupState | null) {
  if (state?.media_scope === "audio") return {
    description: l(
      "当前加密备份文字和录音，不含截图。私密记录也会备份，连接其他电脑时的录音除外。",
      "Backups encrypt local text and recordings, including private records. Screenshots and recordings made while connected to another computer are excluded.",
    ),
    addition: l("加入截图", "Add screenshots"), audio: true,
  };
  if (state?.media_scope === "frames") return {
    description: l(
      "当前加密备份文字和截图，不含录音。私密记录也会备份。",
      "Backups encrypt local text and screenshots, including private records. Recordings are excluded.",
    ),
    addition: l("加入录音", "Add recordings"), audio: false,
  };
  if (state && !state.include_media) return {
    description: l(
      "当前仅备份文字，不含录音和截图。私密记录也会加密备份。",
      "Current backups encrypt text only, including private records. No recordings or screenshots.",
    ),
    addition: l("加入录音和截图", "Add recordings and screenshots"), audio: false,
  };
  return {
    description: l(
      "加密备份本机记录库中的文字、录音和截图，包括私密记录。连接其他电脑时的录音不在其中。",
      "Backups encrypt text, recordings and screenshots in the local library, including private records. Recordings made while connected to another computer are excluded.",
    ),
    audio: true,
  };
}

function description(state?: IncrementalBackupState | null) {
  const last = state?.last,
    contents = scope(state),
    media = last?.media,
    records = last?.records.toLocaleString(lang() === "zh" ? "zh-CN" : "en-US"),
    count = `${records} ${last?.records === 1 ? "record" : "records"}`;
  return [
    !state && l(
      "选好位置后立即开始，首次成功后每天自动备份。",
      "Choose a location to start. After the first backup, Tacit backs up daily.",
    ),
    contents.description,
    state?.path,
    state?.drive && l(
      "每天写入此文件夹，停止后保留已有文件。请在网盘客户端查看同步状态，换机前从另一台电脑验证备份。",
      "Saved to this folder daily. Stopping keeps existing files. Check sync in your drive app and verify the backup from another computer before switching.",
    ),
    last && (state?.drive ? l(
        `上次写入文件夹于 ${formatDateTime(last.created_at, lang())}`,
        `Last saved to the folder on ${formatDateTime(last.created_at, lang())}`,
      ) : l(
        `上次备份于 ${formatDateTime(last.created_at, lang())}`,
        `Last backup on ${formatDateTime(last.created_at, lang())}`,
      )),
    last && (media
      ? l(
          `共 ${records} 条记录，含 ${media.recordings} 段录音、${media.frames} 张截图。`,
          `${count}, ${media.recordings} ${media.recordings === 1 ? "recording" : "recordings"} and ${media.frames} ${media.frames === 1 ? "screenshot" : "screenshots"}`,
        )
      : l(`共 ${records} 条记录。`, count)),
    contents.audio && media?.pending &&
      l(
        `还有 ${media.pending} 段录音未备份完整，下次会自动重试。`,
        media.pending === 1 ? "One incomplete recording will be retried." : `${media.pending} incomplete recordings will be retried.`,
      ),
  ]
    .filter(Boolean)
    .join("\n");
}

function AutomaticBackup(p: { refresh: () => void; revision: () => number }) {
  const backup = read(api.incrementalBackupStatus, { interval: 30000 }),
    memory = settingsMemory();
  const state = backup.value,
    job = action(), archive = action();
  const busy = () => job.busy() || archive.busy();
  function reload() {
    backup.reload();
    p.refresh();
  }
  if (onMac()) {
    cleanup(listen("mac-backup-saved", () => {
      memory.backupKeyHint.set(true);
      job.clear();
      reload();
    }));
  }
  function save(choose: boolean, confirmed?: string) {
    const fresh = !state() || (onMac() && choose);
    void job.run(async () => {
      try {
        const parent = choose ? (await api.pickBackupFolder("folder", {
          confirm: l("选择并备份", "Choose and back up"), note: scope(null).description,
        }))?.path : undefined;
        if (choose && !parent) return;
        const next = await api.saveIncrementalBackup(parent, undefined, confirmed);
        state.set(next);
        if (fresh) memory.backupKeyHint.set(true);
      } finally {
        reload();
      }
    });
  }
  function expand() {
    const target = state(), addition = scope(target).addition;
    if (!target?.selection_id || !addition || backup.error()) return;
    const confirmed = target.selection_id;
    present(() => (
      <Modal title={addition + l("？", "?")} close={dismiss} footer={
        <Footer cancel={dismiss}>
          <Button id="backup-confirm-expand" label={l("加入并备份", "Add and back up")} kind="primary"
            onPress={() => { dismiss(); save(false, confirmed); }} />
        </Footer>
      }>
        <Label>{target.path}</Label>
        <Label>{l(
          "本次和以后的备份都将包含本机记录库中的文字、录音和截图，包括私密记录。连接其他电脑时的录音不在其中。",
          "This and future backups will include local text, recordings and screenshots, including private records. Recordings made while connected to another computer are excluded.",
        )}</Label>
      </Modal>
    ));
  }
  function connect() {
    if (onMac()) {
      void job.run(() => invoke("mac_backup_sheet", { sheet: "cloud" }));
      return;
    }
    present(() => (
      <CloudBackupDialog
        restoring={false}
        submit={async (config) => {
          state.set(await api.saveIncrementalBackup(undefined, config));
          job.clear();
          reload();
          memory.backupKeyHint.set(true);
        }}
      />
    ));
  }
  function drive() {
    present(() => (
      <DriveBackupDialog
        scope={scope().description}
        configured={!!state()}
        save={async (parent) => {
          try {
            state.set(await api.saveDriveBackup(parent));
            job.clear();
            memory.backupKeyHint.set(true);
          } finally {
            reload();
          }
        }}
      />
    ));
  }
  function disconnect(stop: () => Promise<boolean>) {
    void job.run(async () => {
      try {
        await stop();
      } finally {
        reload();
      }
    });
  }
  function manage() {
    const target = state();
    if (!target || backup.error()) return;
    const current = () => !backup.error() && state()?.path === target.path &&
      !!state()?.cloud === !!target.cloud && !!state()?.drive === !!target.drive;
    present(() => <BackupSpace path={target.path} current={current} />);
  }
  return (
    <Group>
      <Setting title={l("自动备份", "Automatic backup")}
        detail={state() === undefined || backup.error() ? undefined : description(state())} />
      <Row style={{ paddingBottom: 12 }} wrap>
        <Button
          id="backup-folder"
          label={l("本地文件夹…", "Local folder…")}
          disabled={busy()}
          onPress={() => save(true)}
        />
        <Button id="backup-drive" label={l("网盘…", "Cloud drive…")} disabled={busy()} onPress={drive} />
        <Button id="backup-cloud" label="S3 / WebDAV…" disabled={busy()} onPress={connect} />
        {state()?.cloud ? (
          <Button
            id="backup-disconnect"
            kind="quiet"
            label={l("停止云备份", "Stop cloud backups")}
            disabled={busy()}
            onPress={() => disconnect(api.disconnectCloudBackup)}
          />
        ) : state()?.drive ? (
          <Button
            id="backup-disconnect-drive"
            kind="quiet"
            label={l("停止网盘备份", "Stop drive backups")}
            disabled={busy()}
            onPress={() => disconnect(api.disconnectDriveBackup)}
          />
        ) : null}
        {state() ? (
          <Button
            id="backup-now"
            label={l("立即备份", "Back up now")}
            disabled={busy()}
            onPress={() => save(false)}
          />
        ) : null}
      </Row>
      {state()?.selection_id && scope(state()).addition && !backup.error() ? (
        <Setting title={l("备份范围", "Backup contents")}>
          <Button id="backup-expand" label={scope(state()).addition + "…"} disabled={busy()} onPress={expand} />
        </Setting>
      ) : null}
      {job.busy() ? (
        <Hint>{l("正在备份…", "Backing up…")}</Hint>
      ) : job.error() || state()?.error ? (
        <Hint danger>{backupErrorText(job.error() ?? state()?.error, lang(), state()?.drive ? "drive" : undefined)}</Hint>
      ) : null}
      <Failure error={backup.error()} retry={reload} />
      {state() === null && !backup.error() ? <BackupEstimate disabled={job.busy()} /> : null}
      <ArchiveSetting backup={backup.error() ? undefined : state()} revision={p.revision} saving={job.busy()}
        job={archive} reload={backup.reload} />
      {state() && !backup.error() ? (
        <Setting title={l("备份空间", "Backup space")}>
          <Button id="manage-space" label={l("管理空间…", "Manage space…")} disabled={busy()} onPress={manage} />
        </Setting>
      ) : null}
      {state()?.requires_cut_key ? (
        <Hint>
          {l(
            "你删过谈话片段。换机前，请重新备份并复制最新的完整密钥，以便核对删除记录。",
            "You deleted conversation segments. Before moving computers, back up again and copy the latest full key backup to verify those deletions.",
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
