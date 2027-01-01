import { batch, computed, signal, View } from "nsh";
import { api, type BackupPoint, type BackupRecovery, type CloudBackup, type HistoryBackupKeyFormat } from "../api";
import { formatDateTimeSeconds } from "../dates";
import { noteDiagnosticButton } from "../report/diagnostic";
import { lang, present, ready, status, t as l } from "../session";
import { Button, Choose, Failure, Field, Hint, Label, Modal, Row, Setting, Space, popup } from "../ui/Controls";
import { WelcomeSignal, WelcomeSurface } from "../ui/WelcomeArt";
import { action } from "../useResource";
import { backupErrorText } from "./backupError";
import { BackupRecoveryResult } from "./BackupRecoveryResult";
import { CloudBackupDialog } from "./CloudBackupDialog";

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
  const folder = signal<string>(),
    cloud = signal<CloudBackup>(),
    points = signal<BackupPoint[]>([]),
    selected = signal(0);
  const point = computed(() => points()[selected()]);
  const format = signal<HistoryBackupKeyFormat>("database"),
    secret = signal("");
  const busy = signal<"list" | "restore" | "finish" | "extract" | "verify">(),
    verification = signal<BackupRecovery>(),
    extracted = signal<string>();
  const failure = signal(""),
    restored = signal<number>();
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
  function source(items: BackupPoint[], path?: string, config?: CloudBackup) {
    batch(() => {
      folder.set(path);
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
      failure.set(backupErrorText(error, lang()));
    } finally {
      busy.set(undefined);
    }
  }
  function choose() {
    void run("list", async () => {
      const path = await api.pickBackupDestination();
      if (!path) return;
      source([], path);
      const saved = await api.listBackupPoints(path);
      source(saved, path);
      if (!saved.length) failure.set(l("这个文件夹里还没有恢复点。", "This folder has no restore points yet."));
    });
  }
  const invalid = () => disabled() || waiting() || (!folder() && !cloud()) || !point() || !secret().trim();
  function submit(task: "restore" | "verify" | "extract") {
    if (invalid() || (task === "verify") !== !!verifyOnly || (task === "extract" && !point()?.id)) return;
    const request = { folder: folder(), cloud: cloud(), point: point()!.id, format: format(), secret: secret().trim() };
    void run(task, async () => {
      if (task === "extract") {
        extracted.set(undefined);
        const output = await api.pickBackupDestination();
        if (!output) return;
        changeKey("");
        extracted.set((await api.extractBackupMedia({ ...request, output })).folder);
      } else if (task === "verify") {
        changeKey("");
        verification.set(validateRecovery(await api.verifyBackupRecovery(request)));
      } else {
        changeKey("");
        const result = await api.restoreLocalBackup(request);
        batch(() => {
          restored.set(result.database.records);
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
    busy() === "verify"
      ? l("正在验证备份…", "Verifying backup…")
      : busy() === "extract"
        ? l("正在另存素材…", "Saving media…")
        : busy() === "list"
          ? l("正在读取恢复点…", "Reading restore points…")
          : busy() === "restore"
            ? l("正在恢复…", "Restoring…")
            : l("正在准备…", "Preparing…");
  const pick = l("选择备份文件夹…", "Choose backup folder…"),
    start = l("开始记录", "Start recording");
  const title = verifyOnly ? l("验证备份", "Verify backup") : l("从备份恢复", "Restore from backup");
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
                      { label: pick, onSelect: choose },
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
              {!verifyOnly && !finished() && point()?.id ? (
                <Button
                  label={l("另存录音和截图…", "Save media as…")}
                  id="extract-media"
                  disabled={invalid()}
                  onPress={() => submit("extract")}
                />
              ) : null}
              {!finished() ? (
                <Button
                  label={verifyOnly ? l("验证", "Verify") : l("恢复", "Restore")}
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
            <Hint>
              {verifyOnly
                ? l(
                    "粘贴单独保存的完整密钥备份，试着在临时库恢复文字，不会改动现有记录。",
                    "Paste the full key backup you saved separately. Tacit tests text recovery in a temporary library without changing your records.",
                  )
                : l(
                    "请粘贴旧电脑的完整密钥备份。文字只能恢复到空库，可能包含备份后删除的记录。录音和截图可另存为未加密文件。",
                    "Paste the full key backup from your old computer. Restoring text requires an empty library and may bring back records deleted later. You can save recordings and screenshots separately as unencrypted files.",
                  )}
            </Hint>
            <Setting
              title={
                cloud()
                  ? cloud()?.provider === "s3"
                    ? "S3"
                    : "WebDAV"
                  : (folder() ?? l("备份文件夹", "Backup folder"))
              }
            >
              <Button id="restore-cloud" label="S3 / WebDAV…" disabled={disabled()} onPress={connect} />
              <Button id="restore-folder" label={pick} disabled={disabled()} onPress={choose} />
            </Setting>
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
                      { value: "database", title: l("数据库密钥", "Database key") },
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
              </>
            ) : null}
            {verifyOnly && cloud() && !verification() ? (
              <Hint>
                {l(
                  "点「验证」会下载这份备份的完整文字库、清单和删除记录，可能产生流量费。不会下载录音和截图。",
                  "Verify downloads the full text library, index and deletion log for this backup. Data charges may apply. Media files stay in cloud storage.",
                )}
              </Hint>
            ) : null}
            {verifyOnly && folder() && point()?.id && !verification() ? (
              <Hint>
                {l(
                  "验证会逐个读取备份中的录音和截图。若文件夹由网盘同步，下载文件可能产生流量费。",
                  "Verification reads every backed-up recording and screenshot. A synced folder may download files and incur data charges.",
                )}
              </Hint>
            ) : null}
            {verification() ? <BackupRecoveryResult lang={lang()} result={verification()!} /> : null}
            {extracted() ? (
              <Label>{l(`录音和截图已另存到 ${extracted()}`, `Media saved to ${extracted()}`)}</Label>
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
