import { batch, computed, signal, View } from "nsh";
import { api, type BackupPoint, type BackupRecording, type BackupRecovery, type CloudBackup, type HistoryBackupKeyFormat } from "../api";
import { formatBytes } from "../i18n";
import { formatDateTimeSeconds } from "../dates";
import { noteDiagnosticButton } from "../report/diagnostic";
import { lang, present, ready, status, t as l } from "../session";
import { Button, Choose, Failure, Field, Hint, Label, Modal, Row, Setting, Space, popup } from "../ui/Controls";
import { WelcomeSignal, WelcomeSurface } from "../ui/WelcomeArt";
import { action } from "../useResource";
import { backupErrorText } from "./backupError";
import { BackupRecoveryResult } from "./BackupRecoveryResult";
import { CloudBackupDialog } from "./CloudBackupDialog";

type LocalBundle = { path: string; kind: "folder" | "file" };

function localBackupNotice(file: boolean, recordingsOnly: boolean, verifyOnly: boolean) {
  const verification = recordingsOnly
    ? l("验证会读取全部录音，从网盘下载可能产生流量费。",
        "Verification reads all recordings. Cloud drive downloads may incur data charges.")
    : l("验证会读取全部录音和截图，网盘同步可能产生流量费。",
        "Verification reads all recordings and screenshots. Data charges may apply.");
  if (verifyOnly) return verification;
  const selection = recordingsOnly
    ? l("可直接选择一段录音。网盘可能下载整个文件。",
        "You can choose one recording directly. Your cloud drive may download the whole file.")
    : file
      ? l("可直接选择一段录音，Tacit 会核对删除记录。网盘可能下载整个文件。",
          "Tacit checks for deletions when you choose a recording. Your cloud drive may download the whole file.")
      : l("可直接选择一段录音，Tacit 可能下载完整文字库来核对删除记录。",
          "You can choose one recording without verifying the backup. Tacit may download the full text library to check for deletions.");
  return verification + "\n" + selection;
}

function validateRecovery(result: BackupRecovery) {
  if (result.key_verified !== true) throw "backup_key_invalid";
  if (
    !Number.isSafeInteger(result.database?.records) ||
    result.database.records < 0 ||
    !["matched", "none", "unknown"].includes(result.deletions) ||
    !["verified", "index_only", "none", "failed"].includes(result.media_check)
  )
    throw "backup_bundle_invalid";
  if (
    (result.media_check === "verified" || result.media_check === "index_only") &&
    (!result.media ||
      ![result.media.recordings, result.media.frames, result.media.pending].every(
        (count) => Number.isSafeInteger(count) && count >= 0,
      ))
  )
    throw "backup_bundle_invalid";
  return result;
}

export function RestoreBackupDialog(p: {
  close: (restored: boolean) => void;
  verifyOnly?: boolean;
  initial?: () => Promise<void>;
}) {
  const verifyOnly = p.verifyOnly;
  const bundle = signal<LocalBundle>(),
    cloud = signal<CloudBackup>(),
    points = signal<BackupPoint[]>([]),
    selected = signal(0);
  const point = computed(() => points()[selected()]);
  const audioOnly = () => point()?.id === "recordings";
  const format = signal<HistoryBackupKeyFormat>("database"),
    secret = signal("");
  const busy = signal<"list" | "restore" | "finish" | "extract" | "verify" | "recordings">(),
    verification = signal<BackupRecovery>(),
    extracted = signal<string>();
  const failure = signal(""),
    restored = signal<number>(),
    withdrawalNotice = signal<string>();
  const recordings = signal<BackupRecording[]>([]), day = signal(""), recording = signal("");
  const byDay = computed(() => recordings().filter(row => row.day === day()));
  const days = computed(() => [...new Set(recordings().map(row => row.day))]);
  const choosing = () => recordings().length > 0;
  function selectDay(value: string) {
    day.set(value);
    recording.set(recordings().find(row => row.day === value)?.token ?? "");
  }
  function clearChoices() {
    recordings.set([]);
    day.set("");
    recording.set("");
  }
  const finished = () => restored() !== undefined;
  const waiting = () => !!p.initial && !ready() && !finished();
  const disabled = () => !!busy() || finished();
  const welcome = () => !!p.initial && !point() && !finished();
  const hubFailure = () => {
    const hub = status()?.hub;
    return hub?.state === "failed"
      ? hub.message || l("后台服务没能启动。", "The background service couldn't start.")
      : undefined;
  };
  function changeKey(value: string) {
    clearChoices();
    secret.set(value.replace(/[\r\n]+/g, " "));
    verification.set(undefined);
    failure.set("");
  }
  function select(index: number) {
    selected.set(index);
    format.set(points()[index]?.sealed ? "sealed" : "database");
    changeKey("");
    extracted.set(undefined);
  }
  function source(items: BackupPoint[], local?: LocalBundle, config?: CloudBackup) {
    batch(() => {
      bundle.set(local);
      cloud.set(config);
      points.set(items);
      select(0);
    });
  }
  function connect() {
    present(() => (
      <CloudBackupDialog
        restoring
        verifyOnly={verifyOnly}
        submit={async (config) => {
          const saved = await api.listBackupPoints(undefined, config);
          if (!saved.length) throw "backup_file_missing";
          source(saved, undefined, config);
        }}
      />
    ));
  }
  async function run(task: NonNullable<ReturnType<typeof busy>>, fn: () => Promise<void>) {
    if (busy()) return;
    busy.set(task);
    failure.set("");
    try {
      await fn();
    } catch (error) {
      failure.set(backupErrorText(error, lang(), bundle()?.kind));
    } finally {
      busy.set(undefined);
    }
  }
  function choose(kind: LocalBundle["kind"]) {
    void run("list", async () => {
      const path = await (kind === "file" ? api.pickBackupFile() : api.pickBackupDestination());
      if (!path) return;
      const local = { path, kind };
      source([], local);
      const saved = await api.listBackupPoints(path);
      if (!saved.length && kind === "file") throw "backup_bundle_invalid";
      source(saved, local);
      if (!saved.length) failure.set(l("这个文件夹里还没有恢复点。", "This folder has no restore points yet."));
    });
  }
  const invalid = () => disabled() || waiting() || (!bundle() && !cloud()) || !point() || !secret().trim();
  function submit(task: "restore" | "verify" | "extract" | "recordings") {
    if (invalid() || (audioOnly() && task === "restore") || (verifyOnly && task !== "verify") || (choosing() && task !== "extract") ||
        ((task === "extract" || task === "recordings") && !point()?.id)) return;
    const request = { folder: bundle()?.path, cloud: cloud(), point: point()!.id, format: format(), secret: secret().trim() };
    void run(task, async () => {
      verification.set(undefined);
      if (task === "recordings") {
        extracted.set(undefined);
        const items = await api.listBackupRecordings(request);
        if (!items.length) {
          failure.set(l("这个恢复点没有可另存的录音。", "There are no recordings to save in this backup."));
          return;
        }
        batch(() => {
          recordings.set(items);
          selectDay(items[0].day);
        });
      } else if (task === "extract") {
        const token = choosing() ? recording() : undefined;
        if (choosing() && (!token || !byDay().some(row => row.token === token))) throw "backup_selection_changed";
        extracted.set(undefined);
        const output = await api.pickBackupDestination();
        if (!output) return;
        changeKey("");
        extracted.set((await api.extractBackupMedia({ ...request, output, recording: token })).folder);
      } else if (task === "verify") {
        extracted.set(undefined);
        if (verifyOnly) changeKey("");
        // In the restore dialog the same masked input is still in use. Any
        // change clears the preview, and restore rechecks the selected source.
        const result = validateRecovery(await api.verifyBackupRecovery(request));
        if (!!result.recordings_only !== audioOnly()) throw "backup_bundle_invalid";
        verification.set(result);
      } else {
        changeKey("");
        const result = await api.restoreLocalBackup(request);
        batch(() => {
          restored.set(result.database.records);
          withdrawalNotice.set(result.warning || result.database.warning);
          cloud.set(undefined);
        });
      }
    });
  }
  function finish() {
    void run("finish", async () => {
      await p.initial?.();
      p.close(finished());
    });
  }
  const progress = () =>
    busy() === "recordings" ? l("正在核验录音清单…", "Checking the recording list…") : busy() === "verify"
      ? l("正在验证备份…", "Verifying backup…")
      : busy() === "extract"
        ? l("正在另存素材…", "Saving media…")
        : busy() === "list"
          ? l("正在读取恢复点…", "Reading restore points…")
          : busy() === "restore"
            ? l("正在恢复…", "Restoring…")
            : l("正在准备…", "Preparing…");
  const pick = l("选择备份文件夹…", "Choose backup folder…"),
    pickFile = l("选择 .tacit-backup 文件…", "Choose .tacit-backup file…"),
    start = l("开始记录", "Start recording");
  const title = verifyOnly ? l("验证备份", "Verify backup") : l("从备份恢复", "Restore from backup");
  function instructions() {
    if (!point()) {
      const location = l("使用网盘客户端时，请从同步目录选择 Tacit Backups 文件夹或 .tacit-backup 文件。",
        "In your synced folder, choose Tacit Backups or a .tacit-backup file.");
      return location + (verifyOnly ? l("验证不会改动现有记录。", " Verification leaves your records unchanged.") : "");
    }
    if (choosing()) return l("旧备份可能包含后来删除的录音片段。", "Older backups may contain audio you deleted later.");
    if (audioOnly()) return l(
      "这份文件只含录音。请粘贴录音电脑的恢复密钥。旧文件可能含后来删除的片段，另存的音频未加密。",
      "This file only contains recordings. Paste the key saved on the recording computer. It may include audio deleted later. Exported audio is unencrypted.",
    );
    if (verifyOnly) return l(
      "粘贴单独保存的完整密钥备份，试着在临时库恢复文字，不会改动现有记录。",
      "Paste the full key backup you saved separately. Tacit tests text recovery in a temporary library without changing your records.",
    );
    return l(
      "请粘贴旧电脑的完整密钥备份。文字只能恢复到空库，可能包含备份后删除的记录。录音和截图可另存为未加密文件。",
      "Paste the full key backup from your old computer. Restoring text requires an empty library and may bring back records deleted later. You can save recordings and screenshots separately as unencrypted files.",
    );
  }
  return (
    <>
      {welcome() ? <WelcomeSurface /> : null}
      <Modal
        banner={welcome() ? <WelcomeSignal /> : undefined}
        id="restore-dialog"
        title={welcome() ? l("欢迎使用 Tacit", "Welcome to Tacit") : title}
        width={welcome() ? 512 : 548}
        close={() => p.close(finished())}
        required={!!p.initial}
        busy={!!busy()}
        footer={
          welcome() ? (
            <Row style={{ paddingTop: 12 }}>
              <Button
                large
                label={l("从备份恢复…", "Restore from backup…")}
                id="choose-initial"
                dropdown
                disabled={disabled()}
                onPress={(event) =>
                  popup(
                    [
                      { label: pick, onSelect: () => choose("folder") },
                      { label: pickFile, onSelect: () => choose("file") },
                      { label: l("我的云存储（S3 / WebDAV）…", "My cloud storage (S3 / WebDAV)…"), onSelect: connect },
                    ],
                    event,
                  )
                }
              />
              <Space />
              <Button large label={start} id="first-start" disabled={disabled()} kind="primary" onPress={finish} />
            </Row>
          ) : waiting() && hubFailure() && !busy() ? (
            <RestoreStartupFailure message={hubFailure()!} />
          ) : (
            <Row wrap>
              {p.initial ? (
                <Button
                  id="first-finish"
                  kind={finished() ? "primary" : "plain"}
                  disabled={!!busy() || waiting()}
                  label={finished() ? start : l("不恢复，直接开始", "Start without restoring")}
                  onPress={finish}
                />
              ) : (
                <Button
                  label={l("关闭", "Close")}
                  id="finish-restore"
                  disabled={!!busy()}
                  onPress={() => p.close(finished())}
                />
              )}
              <Space />
              {choosing() ? (
                <Button label={l("返回", "Back")} id="cancel-recording" disabled={!!busy()} onPress={clearChoices} />
              ) : !verifyOnly && !finished() && point()?.id ? (
                <Button
                  label={audioOnly() ? l("另存全部录音…", "Save all recordings…") : l("另存全部录音和截图…", "Save all media…")}
                  id="extract-media"
                  disabled={invalid()}
                  onPress={() => submit("extract")}
                />
              ) : null}
              {choosing() ? (
                <Button
                  label={l("另存所选录音…", "Save selected recording…")}
                  id="extract-recording"
                  disabled={invalid() || !recording()}
                  kind="primary"
                  onPress={() => submit("extract")}
                />
              ) : !finished() && (verifyOnly || !audioOnly()) ? (
                <Button
                  label={verifyOnly ? l("验证", "Verify") : l("恢复文字", "Restore text")}
                  id="perform-restore"
                  disabled={invalid()}
                  kind="primary"
                  onPress={() => submit(verifyOnly ? "verify" : "restore")}
                />
              ) : null}
            </Row>
          )
        }
      >
        {welcome() ? (
          <>
            <Label size={15} tone="body">
              {l(
                "录音和 AI 对话按时间排列。搜几个字，找回原话。",
                "Recordings and AI chats share a timeline. Search a few words to find the original conversation.",
              )}
            </Label>
            <Label size={13} tone="muted">
              {status()?.firstSpeechModelDownload
                ? l(
                    "首次录音会先下载约 280 MB 的语音模型，下载后自动开始录音。",
                    "Recording will start automatically after a one-time speech model download of about 280 MB.",
                  )
                : l("换了电脑？可以先恢复以前的记录。", "New computer? You can restore your previous records first.")}
            </Label>
          </>
        ) : !finished() ? (
          <>
            {p.initial ? (
              <Row>
                <Button
                  label={l("返回欢迎页", "Back to welcome")}
                  kind="quiet"
                  disabled={!!busy()}
                  onPress={() => source([])}
                />
              </Row>
            ) : null}
            <Hint>{instructions()}</Hint>
            <Row wrap>
              <Button id="restore-folder" label={pick} disabled={disabled()} onPress={() => choose("folder")} />
              <Button id="restore-file" label={pickFile} disabled={disabled()} onPress={() => choose("file")} />
              <Button id="restore-cloud" label="S3 / WebDAV…" disabled={disabled()} onPress={connect} />
            </Row>
            {bundle() || cloud() ? (
              <Label>{bundle()?.path ?? (cloud()?.provider === "s3" ? "S3" : "WebDAV")}</Label>
            ) : null}
            {point() ? (
              <>
                <Setting title={l("恢复点", "Restore point")}>
                  <Choose
                    label={l("恢复点", "Restore point")}
                    id="restore-point"
                    value={String(selected())}
                    disabled={disabled()}
                    change={(v) => select(Number(v))}
                    items={points().map((item, index) => ({
                      value: String(index),
                      title: formatDateTimeSeconds(item.created_at, lang()),
                    }))}
                  />
                </Setting>
                <Setting title={l("密钥类型", "Key type")}>
                  <Choose
                    label={l("密钥类型", "Key type")}
                    value={format()}
                    disabled={disabled()}
                    id="restore-format"
                    change={(value) => {
                      format.set(value === "sealed" ? "sealed" : "database");
                      changeKey("");
                    }}
                    items={[
                      { value: "database", title: audioOnly() ? l("录音恢复密钥", "Recording recovery key") : l("数据库密钥", "Database key") },
                      ...(point()?.sealed ? [{ value: "sealed", title: l("根密钥", "Master key") }] : []),
                    ]}
                  />
                </Setting>
                <Field
                  label={l("粘贴密钥", "Paste key")}
                  id="restore-key"
                  value={secret()}
                  secret
                  disabled={disabled()}
                  change={changeKey}
                />
                {!busy() && !verifyOnly && point()?.id && cloud() ? (
                  <Hint>{l("选择或另存录音时会核对删除记录，可能需要下载完整文字库。",
                    "Selecting or saving audio may download all text to check for deletions.")}</Hint>
                ) : null}
                {!verifyOnly && !choosing() ? (
                  <Row wrap>
                    <Button
                      id="preview-recovery"
                      label={l("验证备份", "Verify backup")}
                      disabled={invalid()}
                      onPress={() => submit("verify")}
                    />
                    {point()?.id ? <Button
                      id="list-recordings"
                      label={l("选择一段录音…", "Choose a recording…")}
                      disabled={invalid()}
                      onPress={() => submit("recordings")}
                    /> : null}
                  </Row>
                ) : null}
                {choosing() ? (
                  <>
                    <Setting title={l("录音日期", "Recording date")}>
                      <Choose
                        label={l("录音日期", "Recording date")}
                        id="recording-day"
                        value={day()}
                        disabled={disabled()}
                        change={selectDay}
                        items={days().map(d => ({ value: d, title: d }))}
                      />
                    </Setting>
                    <Setting title={l("录音", "Recording")}>
                      <Choose
                        label={l("录音", "Recording")}
                        id="recording-time"
                        value={recording()}
                        disabled={disabled()}
                        change={recording.set}
                        items={byDay().map((r, index) => ({
                          value: r.token,
                          title: (r.time || l("录音 ", "Recording ") + (index + 1)) + " · " + formatBytes(r.bytes, lang()),
                        }))}
                      />
                    </Setting>
                    <Hint>{l("所选录音将另存为未加密的音频文件，请选择安全的位置。",
                      "Choose a private location for the unencrypted audio files.")}</Hint>
                  </>
                ) : null}
              </>
            ) : null}
            {!busy() && !choosing() && cloud() && !verification() ? (
              <Hint>
                {l(
                  "验证会下载这份备份的完整文字库、清单和删除记录，可能产生流量费。不会下载录音和截图。",
                  "Verification downloads the full text library, index and deletion log. Data charges may apply. Media files stay in cloud storage.",
                )}
              </Hint>
            ) : null}
            {!busy() && !choosing() && bundle() && point()?.id && !verification() ? (
              <Hint>{localBackupNotice(bundle()?.kind === "file", audioOnly(), !!verifyOnly)}</Hint>
            ) : null}
            {verification() ? <BackupRecoveryResult lang={lang()} result={verification()!} /> : null}
            {extracted() ? (
              <Label>{l(`已另存到 ${extracted()}`, `Saved to ${extracted()}`)}</Label>
            ) : null}
            {waiting() && !busy() && !hubFailure() ? (
              <Hint>{l("正在准备后台…", "Preparing the background service…")}</Hint>
            ) : null}
          </>
        ) : (
          <Label>
            {l(
              `已恢复 ${restored()!.toLocaleString("zh-CN")} 条记录。`,
              `Restored ${restored()!.toLocaleString("en")} ${restored() === 1 ? "record" : "records"}.`,
            )}
          </Label>
        )}
        {finished() && withdrawalNotice() ? <Hint danger>{withdrawalNotice()}</Hint> : null}
        {busy() ? <Hint>{progress()}</Hint> : null}
        {failure() ? <Hint danger>{failure()}</Hint> : null}
      </Modal>
    </>
  );
}

function RestoreStartupFailure(p: { message: string }) {
  const job = action();
  return (
    <View style={{ gap: 8 }}>
      <Hint danger>{p.message}</Hint>
      <Failure error={job.error()} />
      <Row>
        <Button
          disabled={job.busy()}
          label={l("打开日志文件夹", "Open log folder")}
          onPress={() => void job.run(api.logs)}
        />
        <Button
          disabled={job.busy()}
          label={l("重新准备", "Prepare again")}
          kind="primary"
          onPress={() => {
            noteDiagnosticButton("retry");
            void job.run(api.prepareBackendAgain);
          }}
        />
      </Row>
    </View>
  );
}
