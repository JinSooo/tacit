import { cleanup, computed, signal } from "nsh";
import { api, type BackupPruned, type BackupSpace as Space } from "../api";
import { formatBytes } from "../i18n";
import { lang, t as l } from "../session";
import { Button, Field, Footer, Hint, Label, Modal, Setting } from "../ui/Controls";
import { action } from "../useResource";
import { backupErrorText } from "./backupError";
import { backupRetention, cleanupPlan, cleanupReceipt, matchesRetention, retentionCount } from "./backupCleanup";

const size = (bytes: number) => formatBytes(bytes, lang());
const count = (value: number) => value.toLocaleString(lang() === "zh" ? "zh-CN" : "en");

export function BackupEstimate(p: { storageBytes?: number; monthlyUploadBytes?: number; disabled?: boolean }) {
  const estimate = signal<number>(),
    job = action();
  const near = (limit?: number) => !!limit && estimate() !== undefined && estimate()! >= limit * 0.9;
  return (
    <>
      <Setting
        title={l("备份大小", "Backup size")}
        detail={
          estimate() === undefined
            ? undefined
            : l(
                `当前库全量备份约需 ${size(estimate()!)}。`,
                `A full backup of this library is estimated at ${size(estimate()!)}.`,
              )
        }
      >
        <Button
          id="estimate-backup"
          disabled={p.disabled || job.busy()}
          label={job.busy() ? l("正在估算…", "Estimating…") : l("估算本机库", "Estimate local library")}
          onPress={() => {
            estimate.set(undefined);
            void job.run(api.estimateBackup, (value) => estimate.set(value.estimated_bytes));
          }}
        />
      </Setting>
      {near(p.storageBytes) ? (
        <Hint danger>
          {l(
            "这次全量备份可能接近或超过参考容量。",
            "This full backup may approach or exceed the reference storage limit.",
          )}
        </Hint>
      ) : null}
      {near(p.monthlyUploadBytes) ? (
        <Hint danger>
          {l(
            "这次全量备份可能接近或超过参考月上传额度。",
            "This full backup may approach or exceed the reference monthly upload limit.",
          )}
        </Hint>
      ) : null}
      {job.error() ? <Hint danger>{backupErrorText(job.error(), lang())}</Hint> : null}
    </>
  );
}

function impact(preview: Space) {
  return preview.removable_points > 0
    ? l(
        `将删除 ${count(preview.removable_points)} 份旧备份，预计释放 ${size(preview.reclaimable_bytes)}。`,
        `Delete ${count(preview.removable_points)} older backups. Estimated space freed is ${size(preview.reclaimable_bytes)}.`,
      )
    : l(
        `将清理上次留下的文件（删除 0 份备份），预计释放 ${size(preview.reclaimable_bytes)}。`,
        `Remove files left over from the previous cleanup (0 backups). Estimated space freed is ${size(preview.reclaimable_bytes)}.`,
      );
}

function ArchiveNotice(p: { space: Space }) {
  if (!p.space.extra_archive_point || !matchesRetention(p.space)) return null;
  const total = count(p.space.keep + 1);
  return (
    <Hint>{l(
      `共保留 ${total} 份备份，其中 1 份用于恢复长期档案。`,
      `Keeping ${total} backups, including one needed to restore the archive.`,
    )}</Hint>
  );
}

function Preview(p: { space: Space; safe: boolean }) {
  const preview = p.space;
  return (
    <>
      <Label>
        {l(
          `${count(preview.points)} 份备份共占用 ${size(preview.used_bytes)}。`,
          `${count(preview.points)} backups for this library use ${size(preview.used_bytes)}. `,
        )}
        {preview.estimated_bytes === null
          ? l("暂时无法估算下次备份大小。", "The next backup size is unavailable.")
          : l(
              `下次预计新增 ${size(preview.estimated_bytes)}。`,
              `The next backup is estimated to add ${size(preview.estimated_bytes)}.`,
            )}
      </Label>
      {preview.limit_bytes ? (
        <Hint>
          {l(
            `服务商参考容量 ${size(preview.limit_bytes)}。`,
            `Provider storage reference · ${size(preview.limit_bytes)}.`,
          )}
        </Hint>
      ) : null}
      {preview.monthly_upload_bytes ? (
        <Hint>
          {l(
            `服务商参考月上传额度 ${size(preview.monthly_upload_bytes)}。`,
            `Provider monthly upload reference · ${size(preview.monthly_upload_bytes)}.`,
          )}
        </Hint>
      ) : null}
      {preview.limit_bytes || preview.monthly_upload_bytes ? (
        <Hint>
          {l("请向服务商核对账号的实际剩余额度。", "Check your provider for the remaining quota on your account.")}
        </Hint>
      ) : null}
      {preview.warning ? (
        <Hint danger>
          {
            {
              storage: l(
                "下次备份后，本库可能接近或超过参考容量。",
                "After the next backup, this library may approach or exceed the reference storage limit.",
              ),
              upload: l(
                "下次备份可能接近或超过参考月上传额度。",
                "The next backup may approach or exceed the reference monthly upload limit.",
              ),
              disk: l("备份磁盘可能容不下下次备份。", "The backup drive may run low on space during the next backup."),
            }[preview.warning]
          }
        </Hint>
      ) : null}
      <Label>
        {p.safe
          ? impact(preview)
          : preview.removable_points === 0 && preview.reclaimable_bytes === 0
            ? l("没有可以清理的旧备份。", "There are no older backups to remove.")
            : backupErrorText("backup_cleanup_unsafe", lang())}
      </Label>
      <ArchiveNotice space={preview} />
    </>
  );
}

// Keep the preview, the host's plan and the confirmation bound to a single
// destination. Editing the count invalidates even an in-flight preview.
export function BackupSpace(p: { path: string; current: () => boolean }) {
  const keep = signal(String(backupRetention.defaultKeep)),
    preview = signal<Space>(),
    receipt = signal<BackupPruned>();
  const confirming = signal(false),
    looking = signal(false),
    pruning = signal(false),
    failure = signal("");
  const plan = computed(() => (p.current() ? cleanupPlan(keep(), preview()) : undefined));
  let serial = 0;
  cleanup(() => {
    ++serial;
  });
  function reset(text: string) {
    ++serial;
    keep.set(text);
    looking.set(false);
    preview.set(undefined);
    failure.set("");
    receipt.set(undefined);
    confirming.set(false);
  }
  async function checkSpace() {
    const value = retentionCount(keep());
    if (!value || looking() || pruning() || confirming() || !p.current()) return;
    reset(keep());
    const id = serial;
    looking.set(true);
    try {
      const result = await api.backupSpace(value);
      if (id === serial && p.current()) {
        if (result.keep !== value) throw "backup_plan_changed";
        preview.set(result);
      }
    } catch (e) {
      if (id === serial) failure.set(backupErrorText(e, lang()));
    } finally {
      if (id === serial) looking.set(false);
    }
  }
  async function prune() {
    const token = plan(),
      value = retentionCount(keep());
    if (!confirming() || !token || !value || pruning()) return;
    pruning.set(true);
    reset(keep());
    const id = serial;
    try {
      const result = await api.pruneBackup(value, token);
      if (id === serial) {
        receipt.set(result);
        if (!result.incomplete) keep.set(String(backupRetention.defaultKeep));
      }
    } catch (e) {
      if (id === serial) failure.set(backupErrorText(e, lang()));
    } finally {
      if (id === serial) pruning.set(false);
    }
  }
  const title = () =>
    preview()?.removable_points === 0
      ? l("清理剩余文件", "Remove leftover files")
      : l("删除旧备份", "Delete older backups");
  const label = l("保留最近份数", "Recent backups to keep");
  const cancel = () => confirming.set(false);
  return (
    <Modal
      id="backup-space"
      title={l("备份空间", "Backup space")}
      busy={pruning()}
      footer={
        <Footer disabled={pruning()} label={l("关闭", "Close")}>
          <Button
            id="check-space"
            disabled={!retentionCount(keep()) || looking() || pruning() || confirming() || !p.current()}
            onPress={() => void checkSpace()}
            label={l("检查空间", "Check space")}
          />
          {plan() ? (
            <Button id="start-prune" kind="danger" label={title() + "…"} onPress={() => confirming.set(true)} />
          ) : null}
        </Footer>
      }
    >
      <Hint>{p.path}</Hint>
      <Setting title={label}>
        <Field
          id="backup-keep"
          label={label}
          width={108}
          value={keep()}
          change={reset}
          disabled={pruning() || confirming() || !p.current()}
          submit={() => void checkSpace()}
        />
      </Setting>
      {!p.current() ? (
        <Hint danger>{backupErrorText("backup_plan_changed", lang())}</Hint>
      ) : (
        <>
          {looking() ? <Hint>{l("正在检查备份空间…", "Checking backup space…")}</Hint> : null}
          {pruning() ? <Hint>{l("正在清理旧备份…", "Removing older backups…")}</Hint> : null}
          {failure() ? <Hint danger>{failure()}</Hint> : null}
          {preview() ? <Preview space={preview()!} safe={!!plan()} /> : null}
          {receipt() ? <Hint danger={receipt()?.incomplete}>{cleanupReceipt(receipt()!, lang())}</Hint> : null}
          {confirming() && plan() ? (
            <Modal
              title={title() + l("？", "?")}
              danger
              close={cancel}
              footer={
                <Footer cancel={cancel}>
                  <Button id="confirm-prune" kind="danger" label={title()} onPress={() => void prune()} />
                </Footer>
              }
            >
              <ArchiveNotice space={preview()!} />
              <Label>{impact(preview()!)}</Label>
              {preview()?.removable_points !== 0 ? (
                <Hint danger>
                  {l(
                    "只存在于这些旧备份里的内容会永久丢失。",
                    "Anything saved only in these older backups will be permanently lost.",
                  )}
                </Hint>
              ) : null}
            </Modal>
          ) : null}
        </>
      )}
    </Modal>
  );
}
