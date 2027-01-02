import { cleanup, computed, signal } from "nsh";
import { api, type ArchiveStatus, type IncrementalBackupState } from "../api";
import { formatDateTime } from "../dates";
import { dismiss, generation, lang, locked, present, remote, status, t } from "../session";
import { Button, Footer, Hint, Label, Modal, Row, Setting } from "../ui/Controls";
import { type action, read } from "../useResource";
import { backupErrorText } from "./backupError";

const operations = { enable: api.enableArchive, check: api.checkArchive, disable: api.disableArchive };
type Operation = keyof typeof operations;

function destination(backup?: IncrementalBackupState | null) {
  if (!backup?.include_media || backup.media_scope || !backup.path || (backup.drive && backup.cloud)) return;
  return backup.drive ? "drive" : backup.cloud ? "cloud" : "folder";
}

function valid(row: ArchiveStatus, backup?: IncrementalBackupState | null) {
  return row && row.target === destination(backup) && typeof row.enabled === "boolean" &&
    typeof row.eligible === "boolean" && typeof row.plan === "string" && /^[a-f0-9]{64}$/.test(row.plan) &&
    Number.isSafeInteger(row.recordings) && row.recordings >= 0 && Number.isSafeInteger(row.frames) && row.frames >= 0;
}

function problem(issue: ArchiveStatus["issue"]) {
  switch (issue) {
    case "unavailable": return t("暂时无法访问保存位置，请检查连接和权限。", "Can’t reach the backup location. Check the connection and permissions.");
    case "changed": return t("备份位置或授权已变化，请重新核对。", "The backup location or permissions changed. Review them again.");
    case "incomplete": return t("部分资料不完整，请保留本机原件并重新备份。", "Some items are incomplete. Keep the originals and back up again.");
    case "failed": return t("核验失败，文件可能缺失或损坏。请保留本机原件，检查保存位置后重试。", "Verification failed. Files may be missing or damaged. Keep the originals and check the backup location before retrying.");
  }
}

function message(error: unknown, drive?: boolean) {
  const code = error instanceof Error ? error.message : error;
  switch (code) {
    case "backup_plan_changed": case "backup_selection_changed": case "changed":
      return problem("changed");
    case "backup_file_changed": case "backup_file_missing": case "backup_bundle_invalid":
      return problem("failed");
    case "backup_media_missing": case "backup_media_unavailable":
      return problem("incomplete");
    case "unconfirmed":
      return t("暂时无法确认核验结果，请重试。", "Couldn’t confirm the verification result. Try again.");
    default:
      return backupErrorText(code, lang(), drive ? "drive" : undefined);
  }
}

function number(value: number) {
  return value.toLocaleString(lang() === "zh" ? "zh-CN" : "en-US");
}

function verified(row: ArchiveStatus) {
  const at = formatDateTime(row.checked_at, lang()), checked = row.checked, total = row.total;
  if (!at || !row.checked_at || row.issue || !checked || !total || checked < 1 || checked > total ||
      (row.saved_at && !(Date.parse(row.checked_at) >= Date.parse(row.saved_at))) ||
      !Number.isSafeInteger(checked) || !Number.isSafeInteger(total)) return;
  const where = row.target === "cloud" ? t("云存储", "Cloud storage") : t("文件夹", "Folder");
  const count = checked === total
    ? t(`已核验全部 ${number(total)} 个文件`, total === 1 ? "1 file verified" : `All ${number(total)} files verified`)
    : t(`共 ${number(total)} 个文件，本批核验 ${number(checked)} 个，均通过`, `Last batch verified ${number(checked)} of ${number(total)} files`);
  return `${where} · ${count} · ${at}`;
}

function detail(row: ArchiveStatus, stopped: boolean, failedCheck: boolean) {
  if (!row.enabled) return stopped || row.saved_at
    ? t("已停止长期保存和档案回听。已有副本保留，自动备份继续。", "Long-term storage and archive playback are off. Existing copies remain and automatic backups continue.")
    : t("本机尚未开启。录音和截图存入档案后，即使在本机过期也能取回。", "Off on this computer. Archive recordings and screenshots to retrieve them after local expiry.");
  const saved = formatDateTime(row.saved_at, lang());
  if (!saved && !row.recordings && !row.frames) return row.issue ? t("已开启", "On") :
    t("已开启，从下次备份开始保存。", "On. Long-term storage starts with the next backup.");
  const { recordings, frames } = row;
  const items = [
    recordings && t(`${number(recordings)} 段录音`, `${number(recordings)} ${recordings === 1 ? "recording" : "recordings"}`),
    frames && t(`${number(frames)} 张截图`, `${number(frames)} ${frames === 1 ? "screenshot" : "screenshots"}`),
  ].filter(Boolean).join(t("、", ", "));
  const location = row.target === "drive" ? t("已写入网盘文件夹", "Saved to drive folder") : t("已保存", "Saved");
  if (!items && saved) return t("已开启，暂无可长期保存的录音或截图。", "On. No recordings or screenshots to archive yet.");
  const check = items && !row.issue && !failedCheck && (verified(row) ?? t("尚未核验", "Not yet verified"));
  return [[location, items, saved].filter(Boolean).join(" · "), check].filter(Boolean).join("\n");
}

export function ArchiveSetting(p: {
  backup?: IncrementalBackupState | null;
  saving: boolean;
  revision: () => number;
  reload: () => void;
  job: ReturnType<typeof action>;
}) {
  const job = p.job;
  const active = () => {
    const link = status()?.remote;
    return !locked() && !remote() && !link?.switching && !link?.frozen && !link?.binding_error && !!destination(p.backup);
  };
  const version = () => `${generation()}/${p.revision()}`;
  const key = () => JSON.stringify([version(), destination(p.backup), p.backup?.path, p.backup?.store]);
  const last = signal<{ operation: Operation; key: string; version: string }>();
  let revision = 0;
  cleanup(() => { ++revision; });

  // A status poll started before a command must not replace its newer receipt.
  async function load(): Promise<ArchiveStatus | null> {
    const stamp = revision;
    if (!job.busy()) {
      try {
        const next = await api.archiveStatus(generation());
        if (stamp === revision) {
          if (next && !valid(next, p.backup)) throw "backup_selection_changed";
          return next;
        }
      } catch (e) {
        if (stamp === revision) throw e;
      }
    }
    return query.value() ?? null;
  }
  const query = read(load, { enabled: active, key, interval: 30_000 });
  const row = computed(() => active() && !query.error() ? query.value() : undefined);
  const operation = () => last()?.version === version() ? last()?.operation : undefined;
  const running = () => p.saving || job.busy();
  const current = (expected: string, plan: string) => active() && !p.saving && key() === expected && row()?.plan === plan;
  function reload() {
    p.reload();
    query.reload();
  }

  function run(which: Operation, selected: ArchiveStatus, expected: string) {
    if (running() || !current(expected, selected.plan)) return;
    const at = generation(), stamp = ++revision;
    last.set({ operation: which, key: expected, version: version() });
    void job.run(async () => {
      if (which !== "disable") {
        // Recheck the location without substituting a new token. Ordinary
        // status probes the volume, so offline stop uses just the sealed plan.
        const latest = await api.incrementalBackupStatus();
        if (stamp !== revision || !current(expected, selected.plan) || destination(latest) !== selected.target ||
            latest?.path !== p.backup?.path || latest?.store !== p.backup?.store) throw "backup_selection_changed";
      }
      const next = await operations[which](at, selected.plan);
      if (!valid(next, p.backup) || next.enabled !== (which !== "disable")) throw "backup_selection_changed";
      if (which === "check" && !next.issue && !verified(next)) throw "unconfirmed";
      return next;
    }, next => {
      if (stamp === revision && key() === expected && active()) query.value.set(next);
    }).then(() => {
      if (stamp === revision && key() === expected && job.error()) reload();
    });
  }

  function enable() {
    const selected = row(), backup = p.backup, expected = key();
    if (!selected?.eligible || selected.enabled || !backup || running()) return;
    const allowed = () => current(expected, selected.plan) && !!row()?.eligible && !row()?.enabled;
    present(() => (
      <Modal id="archive-confirm" title={t("为这台电脑开启长期保存？", "Turn on long-term storage?")} close={dismiss} footer={
        <Footer cancel={dismiss}>
          <Button id="archive-confirm-enable" kind="primary" label={t("开启长期保存", "Turn on long-term storage")}
            disabled={!allowed()} onPress={() => { dismiss(); run("enable", selected, expected); }} />
        </Footer>
      }>
        <Label bold>{backup.path}</Label>
        <Label>{t(
          "从下次备份起，加密保存本机仍有的文字、录音和截图，含私密记录。连接其他电脑时的录音除外。过期原声不会从旧备份补回。",
          "From the next backup, Tacit encrypts local text, audio and screenshots, including private records. It skips expired audio and recordings made while linked.",
        )}</Label>
        <Hint id="archive-key-notice">{t("换机需要完整密钥备份，请单独保管。停止后保留已有副本。", "Store the full key backup separately. Stopping keeps your files.")}</Hint>
        <Label>{t(
          "本机保留天数不变。主动删除、剪掉或撤回后，时间线不再回放相关原声。旧版本和离线副本可能仍有原件。",
          "Local retention is unchanged. Deleted, cut or withdrawn audio won’t play in the timeline but may remain in older copies.",
        )}</Label>
        {backup.drive ? <Label>{t(
          "其他设备需先获准加入网盘备份，再各自开启长期保存。请在网盘客户端确认上传进度。",
          "Approve each device for drive backups, then opt in on that device. Check uploads in your drive app.",
        )}</Label> : null}
        {!allowed() ? <Hint danger>{problem("changed")}</Hint> : null}
      </Modal>
    ));
  }

  function disable() {
    const selected = row(), expected = key();
    if (!selected?.enabled || running()) return;
    const allowed = () => current(expected, selected.plan) && !!row()?.enabled;
    present(() => (
      <Modal id="archive-stop" title={t("停止长期保存？", "Stop long-term storage?")} close={dismiss} footer={
        <Footer cancel={dismiss}>
          <Button id="archive-confirm-disable" label={t("停止长期保存", "Stop long-term storage")}
            disabled={!allowed()} onPress={() => { dismiss(); run("disable", selected, expected); }} />
        </Footer>
      }>
        <Label>{t("已有档案保留，自动备份继续。时间线将停止从档案回听。重新开启并成功备份后，才能再次回听。", "Existing archives remain and automatic backups continue. Timeline playback from the archive stops until you turn this back on and complete a backup.")}</Label>
        {selected.target === "drive" ? <Label>{t(
          "其他设备也会暂停向这里长期保存。手机将无法从这里回听。以后需要在各台设备上重新确认。",
          "Other devices will stop adding to this archive. Phones won’t be able to play from it. Each device must opt in again.",
        )}</Label> : null}
        {!allowed() ? <Hint danger>{problem("changed")}</Hint> : null}
      </Modal>
    ));
  }

  const progress = () => operation() === "check" ? t("正在读回核验…", "Reading back and verifying…")
    : operation() === "disable" ? t("正在停止…", "Stopping…") : t("正在开启…", "Turning on…");
  const error = computed(() => operation() && job.error() ? message(job.error(), p.backup?.drive)
    : row()?.enabled || row()?.eligible ? problem(row()?.issue) : undefined);
  const warning = () => active() && !job.busy() && !query.error() && error();
  const description = () => job.busy() ? progress() : detail(row()!,
    last()?.key === key() && operation() === "disable" && !job.error(), operation() === "check" && !!job.error());
  return (
    <>
      {query.error() ? (
        <Setting title={t("长期保存", "Long-term storage")} detail={t("暂时无法读取保存状态。", "Couldn’t read storage status.")}>
          <Button id="archive-retry" label={t("重试", "Retry")} disabled={running() || query.busy()} onPress={reload} />
        </Setting>
      ) : row()?.eligible || row()?.enabled ? (
        <>
          <Setting title={t("长期保存", "Long-term storage")} detail={warning() ? undefined : description()}>
            {!row()?.enabled ? (
              <Button id="archive-enable" label={t("开启…", "Turn on…")} disabled={running()} onPress={enable} />
            ) : null}
          </Setting>
          {warning() ? (
            <>
              <Hint danger>{error()}</Hint>
              <Hint>{description()}</Hint>
            </>
          ) : null}
          {row()?.enabled ? (
            <Row wrap style={{ paddingBottom: 8 }}>
              {row()?.eligible && (row()!.recordings > 0 || row()!.frames > 0) ? (
                <Button id="archive-check" label={verified(row()!) && row()!.checked !== row()!.total ? t("核验下一批", "Verify next batch")
                  : row()?.target === "drive" ? t("核验文件夹", "Verify folder") : t("核验", "Verify")}
                  disabled={running()} onPress={() => run("check", row()!, key())} />
              ) : null}
              <Button id="archive-disable" kind="quiet" label={t("停止长期保存…", "Stop long-term storage…")} disabled={running()} onPress={disable} />
            </Row>
          ) : null}
        </>
      ) : warning() ? <Hint danger>{error()}</Hint> : null}
    </>
  );
}
