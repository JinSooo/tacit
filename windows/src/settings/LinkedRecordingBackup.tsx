import { computed, signal } from "nsh";
import { api, type LinkedAction, type LinkedRecordings } from "../api";
import { formatDateTime } from "../dates";
import { generation, lang, ready, remote, status, t } from "../session";
import { Button, confirm, Group, Setting, Toggle } from "../ui/Controls";
import { action, read } from "../useResource";

function problem(issue?: LinkedRecordings["issue"]) {
  switch (issue) {
    case "waiting": return t("等待直连主电脑，离线时不会改走中转。", "Waiting for a direct connection to the main computer.");
    case "changed": return t("授权或录音状态有变，请核对主电脑的备份设置。", "Access or recordings changed. Check backup settings on the main computer.");
    case "empty": return t("还没有可完整备份的录音。已有文件保留。", "No complete recordings to back up yet. Previous files are kept.");
    case "failed": return t("未能确认写入，请检查主电脑的网盘文件夹和剩余空间。", "Couldn’t confirm delivery. Check the drive folder and available space on the main computer.");
    case "busy": return t("备份正在进行。", "A backup is in progress.");
  }
}

function backupBusy(error: unknown) {
  const code = error instanceof Error ? error.message : error;
  return code === "busy" || code === "backup_busy" || code === "backup_database_in_use";
}

export function LinkedRecordingBackup(p: {
  text: (receipt?: LinkedRecordings["library_backup"]) => string;
  originals: () => string;
}) {
  const active = () => {
    const r = status()?.remote;
    return ready() && remote() && (r?.role === "admin" || r?.role === "view") && !r.switching && !r.frozen && !r.binding_error;
  };
  const direct = () => active() && status()?.remote?.channel?.kind === "direct";
  const context = () => generation() + "/" + status()?.remote?.role;
  const job = action(), disabling = action(), step = signal<LinkedAction>(), prepared = signal(""), copied = signal("");
  const query = read(async signal => {
    const row = await api.linkedRecordings("status", generation());
    if (!signal.aborted && backupBusy(job.error())) job.clear();
    return row;
  }, {
    key: () => context() + "/" + direct(), enabled: active, interval: () => background() ? 5000 : 60_000,
  });
  const error = signal<LinkedRecordings["issue"]>();
  const state = computed(() => active() && (!query.error() || backupBusy(query.error())) ? query.value() : undefined);
  const tag = () => context() + "/" + state()?.slot;
  const consent = () => direct() && !!state()?.available && !!state()?.slot && prepared() === tag();
  function background(): boolean { return backupBusy(query.error()) || backupBusy(job.error()); }
  const startingArchive = () => job.busy() && step() === "archive-enable";
  const running = () => background() || startingArchive() || (job.busy() && (step() === "enable" || step() === "run"));
  const archiving = () => !!state()?.archive_enabled || startingArchive();
  const canArchive = () => direct() && state()?.enabled && state()?.archive_available && state()?.available &&
    /^[a-f0-9]{64}$/.test(state()?.archive_session ?? "");
  const canCopy = () => active() && !!state()?.slot &&
    ((direct() && state()?.available) || !!state()?.last || !!state()?.archive_last);
  function start(which: "prepare" | "enable" | "run" | "archive-enable") {
    const row = state(), at = generation(), expected = tag();
    if (!row?.slot || job.busy() || (which === "prepare" ? !canCopy() : !direct() || !row.available) ||
        (which === "enable" && !consent()) || (which === "archive-enable" && !canArchive())) return;
    step.set(which);
    error.set(undefined);
    copied.set("");
    void job.run(() => api.linkedRecordings(which, at, which === "run" ? undefined : row.slot,
      which === "archive-enable" ? row.archive_session : undefined), next => {
      if (expected !== tag() || !active()) return;
      if (which === "prepare") {
        if (!next.copied || next.slot !== row.slot) {
          error.set(next.issue ?? "failed");
          prepared.set("");
          return;
        }
        copied.set(expected);
        prepared.set(expected);
      } else {
        prepared.set("");
        error.set(next.issue);
        query.reload();
      }
    }).then(() => { if (backupBusy(job.error())) query.reload(); });
  }
  function changeArchive(on: boolean) {
    const at = generation(), expected = tag(), session = state()?.archive_session;
    if (!active() || disabling.busy()) return;
    if (!on) {
      // A separate action can interrupt an outstanding transfer. Stopping
      // here is local, even when the main computer is no longer reachable.
      void disabling.run(async () => {
        const result = await api.linkedRecordings("archive-disable", at);
        if (result.archive_enabled !== false) throw "backup_failed";
      }, () => {
        if (expected !== tag()) return;
        job.clear(); error.set(undefined); query.reload();
      });
      return;
    }
    if (!canArchive()) return;
    confirm({
      title: t("长期保存这台电脑的录音？", "Keep recordings from this computer long term?"),
      message: t(
        "本次配对下仍在本机的完整录音和新录音，含私密录音，会逐场加密并直传到主电脑的网盘文件夹。已撤回、剪切过和旧配对的录音不纳入。\n\n本机过期、删除、剪切或停止备份不会清除已写入的文件。持有密钥的人仍可另存后来删掉的原声。\n\n档案和每日备份使用同一把录音恢复密钥。请把密钥和网盘分开保管。",
        "Each complete recording from this pairing, including private audio still here and new recordings, goes encrypted to the main computer’s drive folder. Cuts, withdrawals and earlier pairings are excluded.\n\nExpiry, deletion, edits and stopping backup leave existing files in place. Anyone with the key can still recover audio you later delete.\n\nThe archive and daily backup share one recording key. Keep it separate from the drive.",
      ),
      label: t("已另存密钥，开启", "I saved the key, turn on"),
      submit: async () => {
        if (!canArchive() || job.busy() || at !== generation() || tag() !== expected || state()?.archive_session !== session)
          throw "backup_selection_changed";
        start("archive-enable");
      },
    });
  }
  const archiveText = computed(() => {
    const row = state();
    if (disabling.error()) return t("未能关闭长期保存，请重试。", "Couldn’t turn off long-term storage. Try again.");
    if (disabling.busy()) return t("正在停止长期保存…", "Stopping long-term storage…");
    if (startingArchive()) return t("正在逐场加密并发送录音…", "Encrypting and sending each recording…");
    if (!direct()) return problem("waiting");
    if (row?.archive_issue) return problem(row.archive_issue);
    if (!row?.archive_enabled) return row?.archive_last
      ? t("已保存的文件保留，每日备份继续。", "Existing files stay in place. Daily backups continue.")
      : t("每场录音单独保存，本机过期后仍可用录音恢复密钥取回。", "Keep each recording in a separate file. Use the recording key to recover it after local expiry.");
    if (!row.archive_last || !row.archive_count || !row.slot)
      return t("等待可完整保存的录音。", "Waiting for a complete recording.");
    const count = row.archive_count.toLocaleString(lang() === "zh" ? "zh-CN" : "en-US");
    const when = formatDateTime(row.archive_last, lang());
    return t(`上次新增 ${count} 场 · ${when}。已写入主电脑的网盘文件夹，上传进度请在网盘客户端确认。`,
      `Last added ${count} ${row.archive_count === 1 ? "recording" : "recordings"} on ${when} to the main computer’s drive folder. Check the drive app for upload progress.`) +
      "\nTacit Backups/Devices/Computer-" + row.slot.slice(0, 8) + ".archive\n" +
      t("在“恢复”中选取其中一场的 .tacit-backup 文件，用这台电脑的录音恢复密钥另存。",
        "In Restore, choose a .tacit-backup file from this folder. Use this computer’s recording key to save that recording.");
  });
  function stop() {
    const at = generation(), expected = tag();
    confirm({
      title: t("停止备份这台电脑的录音？", "Stop backing up this computer’s recordings?"),
      message: archiving() ? t("长期保存也会停止，已写入的文件保留。请保管录音恢复密钥。文字同步不受影响。",
        "Long-term storage will stop too. Existing files stay in place. Keep the recording key. Text sync continues.")
        : t("已有网盘文件保留。请保管对应的录音恢复密钥。文字同步不受影响。",
        "Existing files stay on the drive. Keep the matching recording key. Text sync continues."),
      label: t("停止备份", "Stop backing up"),
      submit: async () => {
        if (!active() || at !== generation() || tag() !== expected) throw "backup_selection_changed";
        const result = await api.linkedRecordings("stop", at);
        if (result.enabled || result.issue) throw "backup_failed";
      },
      done: () => {
        prepared.set(""); copied.set(""); error.set(undefined); job.clear(); query.reload();
      },
    });
  }
  const statusText = computed(() => {
    const row = state();
    if (!active()) return t("暂时无法确认本机录音的备份状态。", "Recording backup status is unavailable.");
    if (background()) return problem("busy");
    if (running() && !startingArchive()) return t("正在加密并发送录音…", "Encrypting and sending recordings…");
    if (job.error() || query.error()) return t("暂时无法读取录音备份设置，请稍后重试。", "Couldn’t read recording backup settings. Try again later.");
    if (!direct()) return row?.enabled ? problem("waiting") : t("请直连主电脑，确认是否允许备份原声。", "Connect directly to check recording backup access.");
    if (!row) return t("正在确认主电脑的授权…", "Checking access on the main computer…");
    const issue = problem(error() ?? row.issue);
    if (!row.available && !issue) return t("如需备份原声，请先在主电脑的“自动备份 › 其他设备”中允许这台电脑加入。",
      "To include these recordings, allow this computer under Automatic backup › Other devices on the main computer.");
    const count = row.recordings ?? 0;
    return [issue, row.enabled && row.last ?
      t(`${formatDateTime(row.last, lang())} 已向主电脑发送 ${count} 段录音。网盘上传进度请在主电脑确认。`,
        `Sent ${count} ${count === 1 ? "recording" : "recordings"} to the main computer on ${formatDateTime(row.last, lang())}. Check the drive app for upload progress.`)
      : !row.enabled && row.available ? t("主电脑已允许加入。请先另存这台电脑的录音恢复密钥。",
        "The main computer has granted access. Save this computer’s recording recovery key first.") : undefined,
      row.pending ? t(`${row.pending} 段未纳入。`, `${row.pending} excluded.`) : undefined,
      (row.enabled || consent()) && row.file ? "\nTacit Backups/Devices/" + row.file : undefined,
    ].filter(Boolean).join(" ");
  });
  return (
    <>
      <Group rows>
        <Setting title={t("主电脑的文字备份", "Text on the main computer")}
          detail={p.text(direct() ? state()?.library_backup : undefined)} />
        <Setting title={t("这台电脑的原声", "Recordings on this computer")} detail={p.originals()} />
      </Group>
      <Group rows id="linked-recordings">
        <Setting title={t("录音备份", "Recording backup")} detail={statusText()}>
          {canCopy() && !running() ? (
            <Button id="linked-copy" disabled={job.busy()} onPress={() => start("prepare")}
              label={copied() === tag() ? t("已复制密钥", "Key copied") : t("复制录音恢复密钥", "Copy recording key")} />
          ) : null}
        </Setting>
        {consent() && !state()?.enabled && !running() ? (
          <Setting title={t("加入主电脑的网盘备份", "Join drive backups")}
            detail={t("每天把当前配对下可核对的完整录音（含私密录音）在本机加密后直传。未完成、剪切过和旧配对的录音不纳入。每次成功后替换上次的文件。已清理的录音不会保留，请提前另存。密钥请与网盘分开保存。",
              "Complete recordings from this pairing, including private audio, are encrypted here and sent daily over a direct connection. Cuts, unfinished and earlier recordings are excluded. Each update replaces the previous file. Save audio before removing it locally. Keep the key separate.")}>
            <Button id="linked-enable" label={t("已保存密钥，开启备份", "I saved the key, start backup")}
              disabled={job.busy()} onPress={() => start("enable")} />
          </Setting>
        ) : null}
        {state()?.enabled || running() ? (
          <Setting title={t("每天更新", "Update daily")}
            detail={t("每次成功后替换上次的文件。换机后在“自动备份 › 恢复”中打开，用这把密钥按日期另存录音。", "Each successful update replaces the last file. On a new computer, open it in Automatic backup › Restore. Use this key to save recordings by date.")}>
            {state()?.available && direct() && !running() ? (
              <Button id="linked-run" label={t("立即备份", "Back up now")} disabled={job.busy()} onPress={() => start("run")} />
            ) : null}
            <Button id="linked-stop" label={t("停止…", "Stop…")} onPress={stop} />
          </Setting>
        ) : null}
        {state()?.enabled && (archiving() || canArchive() || state()?.archive_issue) ? (
          <Setting title={t("长期保存", "Long-term storage")} detail={archiveText()}>
            <Toggle id="linked-archive" label={t("长期保存录音", "Keep recordings long term")} value={archiving()}
              disabled={disabling.busy() || (!archiving() && (!canArchive() || running() || job.busy()))}
              change={changeArchive} />
          </Setting>
        ) : state()?.enabled && direct() && state()?.available ? (
          <Setting title={t("长期保存", "Long-term storage")}
            detail={t("请先在主电脑的“自动备份”中开启长期保存，再在这台电脑确认。", "First turn on long-term storage in Automatic backup on the main computer, then confirm here.")} />
        ) : null}
      </Group>
    </>
  );
}
