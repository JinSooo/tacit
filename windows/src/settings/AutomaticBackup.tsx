import { cleanup } from "nsh";
import { invoke, listen, onMac } from "../bridge";
import { api, type IncrementalBackupState } from "../api";
import { formatDateTime } from "../dates";
import { changed, dismiss, lang, present, remote, t as l } from "../session";
import { Button, Failure, Footer, Group, Hint, Label, Modal, Row, Setting } from "../ui/Controls";
import { action, read } from "../useResource";
import { backupErrorText } from "./backupError";
import { BackupEstimate, BackupSpace } from "./BackupSpace";
import { CloudBackupDialog } from "./CloudBackupDialog";
import { KeyBackup } from "./KeyBackup";
import { settingsMemory } from "./memory";
import { RestoreBackupDialog } from "./RestoreBackup";

export function BackupPage() {
  const recovery = action();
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
      {!remote() ? <AutomaticBackup /> : null}
      <Group rows>
        <KeyBackup />
        {!remote() ? (
          <Setting title={l("验证与恢复", "Verify and restore")}>
            <Button id="verify-backup" label={l("验证…", "Verify…")} onPress={() => show(true)} />
            <Button id="restore-backup" label={l("恢复…", "Restore…")} onPress={() => show(false)} />
          </Setting>
        ) : null}
        {recovery.error() ? <Failure error={recovery.error()} /> : null}
      </Group>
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
    last &&
      l(
        `上次备份于 ${formatDateTime(last.created_at, lang())}`,
        `Last backup on ${formatDateTime(last.created_at, lang())}`,
      ),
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

function AutomaticBackup() {
  const backup = read(api.incrementalBackupStatus, { interval: 30000 }),
    memory = settingsMemory();
  const state = backup.value,
    job = action();
  if (onMac()) {
    cleanup(listen("mac-backup-saved", () => {
      memory.backupKeyHint.set(true);
      job.clear();
      backup.reload();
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
        backup.reload();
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
      <Setting title={l("自动备份", "Automatic backup")}
        detail={state() === undefined || backup.error() ? undefined : description(state())} />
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
      {state()?.selection_id && scope(state()).addition && !backup.error() ? (
        <Setting title={l("备份范围", "Backup contents")}>
          <Button id="backup-expand" label={scope(state()).addition + "…"} disabled={job.busy()} onPress={expand} />
        </Setting>
      ) : null}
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
