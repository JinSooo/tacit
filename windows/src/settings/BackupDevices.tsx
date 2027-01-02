import { computed } from "nsh";
import { api, type LinkedRecordings } from "../api";
import { formatDateTime } from "../dates";
import { deviceLabels } from "../deviceLabels";
import { formatBytes, type Lang } from "../i18n";
import { canEdit, generation, lang, remote, t } from "../session";
import type { DeviceInfo, DeviceSettings, LibraryBackup } from "../settingsTypes";
import { Button, confirm, Group, Setting } from "../ui/Controls";
import { read } from "../useResource";
import { LinkedRecordingBackup } from "./LinkedRecordingBackup";

const show = (at: string, lang: Lang) => formatDateTime(at, lang);

export function libraryDetail(state: DeviceSettings["library_backup"], language: Lang) {
  const l = (zh: string, en: string) => language === "zh" ? zh : en;
  if (!state) return l("请在主电脑的“自动备份”里确认。", "Check Automatic Backup on the main computer.");
  if (state.target === "off") return l("主电脑未开启自动备份。", "Automatic backup is off on the main computer.");
  if (state.problem) return l("上次备份遇到问题，请在主电脑检查。", "The last backup had a problem. Check the main computer.");
  if (!state.last) return l("还没有成功备份的记录。", "No successful backup reported yet.");
  const at = show(state.last, language);
  return state.target === "drive"
    ? l(`${at} 写入网盘文件夹，上传进度请在主电脑的网盘客户端确认。`, `Written to the drive folder on ${at}. Check upload progress in the main computer’s drive app.`)
    : state.target === "cloud"
      ? l(`${at} 备份到云端。`, `Backed up to cloud storage on ${at}.`)
      : l(`${at} 备份到文件夹。`, `Backed up to a folder on ${at}.`);
}

function savedText(device: { backup_records?: number; records?: number }, state: LibraryBackup | undefined, language: Lang) {
  const l = (zh: string, en: string) => language === "zh" ? zh : en;
  if (state?.target === "off") return l("主电脑未开启自动备份。", "Automatic backup is off on the main computer.");
  if (state?.problem) return l("上次备份遇到问题，请在主电脑检查。", "Check the backup problem on the main computer.");
  if (state && !state.last) return l("主电脑尚无成功备份。", "No completed backup on the main computer.");
  const count = device.backup_records;
  if (count == null || !state?.last) return l("无法确认上次备份收录了多少文字。", "The text count for the last backup is unknown.");
  const saved = count === 0
    ? l("上次电脑备份未收录这台设备的文字。", "The last computer backup had no text from this device.")
    : l(`上次电脑备份含 ${count.toLocaleString("zh-CN")} 条文字。`, `The last computer backup included ${count.toLocaleString("en-US")} ${count === 1 ? "record" : "records"}.`);
  if (device.records == null || device.records <= count || !Number.isSafeInteger(device.records)) return saved;
  return saved + " " + l(`主电脑现在有 ${device.records.toLocaleString("zh-CN")} 条，请再备份一次。`,
    `The main computer now has ${device.records.toLocaleString("en-US")} ${device.records === 1 ? "record" : "records"}. Back up again.`);
}

function deviceDetail(device: DeviceInfo, state: LibraryBackup | undefined, language: Lang) {
  const l = (zh: string, en: string) => language === "zh" ? zh : en;
  const text = savedText(device, state, language);
  const join = device.drive_backup?.join;
  const location = join ? "Tacit Backups/Devices/" + join.file + (join.bytes ? " · " + formatBytes(join.bytes, language) : "") : "";
  if (device.platform !== "android" && join) {
    const count = join.recordings ?? 0;
    const detail = join.last ? l(
      `${show(join.last, language)} 收到 ${count} 段加密录音。${join.pending ? `${join.pending} 段未纳入。` : ""}网盘上传进度请在客户端确认。\n${location}`,
      `Received ${count} encrypted ${count === 1 ? "recording" : "recordings"} on ${show(join.last, language)}. ${join.pending ? `${join.pending} excluded. ` : ""}Check the drive app for upload progress.\n${location}`,
    ) : l("已允许加入。请在录音电脑的“备份与取回”中保存录音恢复密钥并确认。",
      "Allowed to join. Save the recording key and confirm under Backup and recovery on that computer.");
    return text + " " + detail;
  }
  if (device.platform !== "android") {
    return text + " " + l("连接主电脑期间录下的原声留在录音电脑上。",
      "Recordings made while linked stay on the computer that recorded them.");
  }
  if (join) {
    const state = join.last
      ? l(`${show(join.last, language)} 收到手机加密备份，网盘上传进度请在客户端确认。\n${location}`,
        `Received the encrypted phone backup on ${show(join.last, language)}. Check the drive app for upload progress.\n${location}`)
      : l("已允许加入。请在手机的“设置 › 云备份”里确认并保存手机恢复密钥。", "Allowed to join. Confirm in Settings › Cloud backup on the phone and save its recovery key.");
    return text + " " + state + (device.phone_backup?.problem ? " " + l("手机的独立备份遇到问题。", "The separate phone backup had a problem.") : "");
  }
  const report = device.phone_backup;
  if (!report || report.mode === "unknown") {
    return text + " " + l("无法确认手机原声的备份状态，请在手机上检查。", "Check the phone to confirm whether recordings are backed up.");
  }
  const note = report.mode === "off" ? l("手机自动备份未开启。", "Automatic phone backups were off.")
    : report.problem ? l("手机备份遇到问题。", "The phone reported a backup problem.")
    : !report.last ? l("手机还没有成功的自动备份。", "No completed automatic phone backup reported.")
    : report.mode === "text" ? l("手机自动备份只含文字。", "The automatic phone backup only included text.")
    : report.has_audio ? l(`${show(report.last, language)} 的手机备份含录音。`, `The ${show(report.last, language)} phone backup included recordings.`)
    : l("上次手机备份不含录音。", "The last phone backup contained no recordings.");
  return [text, note, l(`手机上次报告于 ${show(report.observed, language)}`, `Last reported by phone on ${show(report.observed, language)}`)].join(" ");
}

export function BackupDevices(p: { revision: () => number }) {
  const source = () => String(generation()) + "/" + remote();
  const directory = read(api.deviceSettings, { key: () => source() + "/" + p.revision(), enabled: canEdit, interval: 30_000 });
  const data = () => !directory.error() && canEdit() ? directory.value() : undefined;
  const devices = computed(() => {
    const value = data();
    return value?.devices.filter(d => d.role !== "agent" && !d.main_computer && d.id !== value.current_device_id &&
      ["android", "mac", "windows"].includes(d.platform) && (!remote() || d.platform === "android" || value.devices.some(row => row.main_computer))) ?? [];
  });
  const label = computed(() => deviceLabels(data()?.devices ?? [], lang()));
  const usage = read(api.localUsage, { key: source });
  const current = () => data()?.devices.find(d => d.id === data()?.current_device_id);
  const captured = () => usage.error() ? undefined : usage.value()?.groups.remoteAudio;
  function text(receipt?: LinkedRecordings["library_backup"]) {
    const library = data()?.library_backup ?? receipt;
    const device = current() ?? (receipt && { backup_records: receipt.records });
    return [libraryDetail(library, lang()),
      device && !library?.problem && library?.last && savedText(device, library, lang()),
      t("换机要用主电脑的备份和密钥。", "Use the main computer’s backup and key to restore."),
    ].filter(Boolean).join(" ");
  }
  const originals = () => t("主电脑的文字备份不含这里录下的原声。录音需单独备份。",
    "The main text backup excludes recordings made here. Back them up separately.") +
    (captured() ? t(` 连接其他电脑时录下的原声占 ${formatBytes(captured()!, lang())}。`,
      ` Recordings made while linked use ${formatBytes(captured()!, lang())}.`) : "");
  function configure(device: DeviceInfo) {
    const offer = device.drive_backup;
    if (!offer || !canEdit() || remote()) return;
    const current = generation(), enable = !offer.join, name = label()(device.id);
    confirm({
      title: enable ? t(`允许“${name}”加入网盘备份？`, `Allow “${name}” to join drive backups?`)
        : t(`停止接收“${name}”的备份？`, `Stop receiving backups from “${name}”?`),
      message: enable && device.platform !== "android" ? t(
        "还需在对方电脑上确认。它会加密当前配对下可核对的完整录音（含私密录音），直连发送到这台电脑的网盘文件夹。每次成功后替换上次的录音文件。录音恢复密钥由对方电脑单独保存。",
        "Confirm on the other computer too. It will encrypt complete, verified recordings from this pairing, including private audio, and send them directly to this computer’s drive folder. Each successful update replaces the previous file. Keep the recording key separately on the other computer.",
      ) : enable ? t(
        "还需在手机上确认。手机会把文字和保留的录音（含私密内容）加密，直连时发送到这台电脑的网盘文件夹。每次成功后替换上次的手机文件。请单独保存手机恢复密钥。",
        "Confirm on the phone too. The phone encrypts its text and retained recordings, including private content, and sends them directly to this computer’s drive folder. Each successful backup replaces the previous phone file. Keep the phone recovery key separately.",
      ) : t("停止接收新文件，已有备份保留。设备同步和主电脑的自动备份继续运行。",
        "Existing files stay in place. Device sync and automatic backups on this computer continue."),
      label: enable ? t("允许加入", "Allow") : t("停止接收", "Stop receiving"),
      submit: async () => {
        const row = data()?.devices.find(d => d.id === device.id);
        if (remote() || !canEdit() || generation() !== current || row?.drive_backup?.selection !== offer.selection)
          throw "backup_selection_changed";
        await api.configureDeviceBackup(device.id, enable, offer.selection, current);
      },
      done: directory.reload,
    });
  }
  return (
    <>
      {remote() ? <LinkedRecordingBackup text={text} originals={originals} /> : captured() ? (
        <Group rows>
          <Setting title={t("连接其他电脑时的录音", "Recordings made while linked")}
            detail={t(`这台电脑上还有 ${formatBytes(captured()!, lang())}，不在自动备份中。`,
              `${formatBytes(captured()!, lang())} on this computer is excluded from automatic backup.`)} />
        </Group>
      ) : null}
      {devices().length ? (
        <Group rows title={t("其他设备", "Other devices")} id="backup-devices"
          hint={devices().some(d => d.platform === "android") ?
            t("取回手机原声，请在 Android 的“设置 › 云备份”里使用手机备份和对应密钥。", "For phone audio, use the phone backup and matching key in Android Settings › Cloud backup.") : undefined}>
          <Each of={devices()} key={d => d.id}>
            {d => (
              <Setting title={label()(d().id)} detail={deviceDetail(d(), data()?.library_backup, lang())}>
                {!remote() && d().drive_backup ? (
                  <Button id={"drive-access-" + d().id}
                    label={d().drive_backup?.join ? t("停止接收…", "Stop receiving…") : t("允许加入…", "Allow to join…")}
                    onPress={() => configure(d())} />
                ) : null}
              </Setting>
            )}
          </Each>
        </Group>
      ) : directory.error() && !remote() ? (
        <Group rows><Setting title={t("其他设备", "Other devices")} detail={t("暂时读不到设备，无法确认各端的备份范围。", "The backup coverage of other devices is unavailable.")} /></Group>
      ) : null}
    </>
  );
}
