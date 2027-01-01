import { computed, signal, View } from "nsh";
import { api, RequestError } from "./api";
import { deletionPeriod } from "./deletionPeriod";
import { back, canForget, changed, generation, lang, notice, t } from "./session";
import { Button, Failure, Footer, Hint, Label, Loading, Modal, Segmented } from "./ui/Controls";
import { noteDiagnosticButton } from "./report/diagnostic";
import { action, read } from "./useResource";

const ranges = [15, 60, 180];
export function RecentDeletionDialog(p: { generation: number }) {
  const minutes = signal(15);
  const allowed = computed(() => canForget() && generation() === p.generation);
  const load = read(() => api.previewRecentDeletion(minutes(), p.generation), {
    key: () => String(minutes()),
    enabled: allowed,
  });
  const job = action();
  const retry = () => {
    job.clear();
    load.reload();
  };
  const preview = computed(() => {
    const data = load.value();
    return data?.minutes === minutes() && allowed() && !load.error() && !load.busy() && !job.error() ? data : undefined;
  });
  function remove() {
    const data = preview();
    if (!data?.count) return;
    if (job.busy()) return;
    noteDiagnosticButton("recent_delete.confirm");
    void job.run(
      () => api.forgetRecent(data, p.generation),
      ({ deleted }) => {
        back();
        changed(true);
        notice.set(t(`已删除 ${deleted} 条记录`, `Deleted ${deleted} records`));
      },
    );
  }
  const problem = computed(() => {
    const error = job.error();
    const code = error instanceof RequestError ? error.status : 0;
    if (code === 409)
      return t("记录已变化，请重新预览后确认。", "The selection changed. Refresh the preview before deleting.");
    if (code === 429)
      return t(
        "一次能远程删除的记录有限，请选短一点的时间，或到保存记录的那台电脑上删除。",
        "Choose a shorter time or delete on the computer that stores these records.",
      );
    return t("无法完成删除，请重新预览。", "Deletion failed. Refresh the preview.");
  });
  return (
    <Modal
      id="recent-deletion"
      title={t("删除最近的记录", "Delete recent records")}
      close={back}
      busy={job.busy()}
      danger
      footer={
        <Footer cancel={back} disabled={job.busy()}>
          <Button
            id="forget-confirm"
            label={t("永久删除", "Delete permanently")}
            kind="danger"
            disabled={job.busy() || !preview()?.count}
            onPress={remove}
          />
        </Footer>
      }
    >
      <Segmented
        value={minutes()}
        disabled={job.busy()}
        change={(n) => {
          job.clear();
          minutes.set(n);
        }}
        options={ranges.map((n) => ({
          value: n,
          label: n === 15 ? t("15 分钟", "15 min") : n === 60 ? t("1 小时", "1 hour") : t("3 小时", "3 hours"),
        }))}
      />
      {!allowed() ? (
        <Hint danger>
          {t(
            "连接或管理权限已经变化，请关闭后重新打开。",
            "The connection or your access has changed. Reopen the preview.",
          )}
        </Hint>
      ) : job.error() ? (
        <View>
          <Hint danger>{problem()}</Hint>
          <Button
            label={t("重新预览", "Refresh preview")}
            id="retry-preview"
            onPress={() => {
              noteDiagnosticButton("retry");
              retry();
            }}
          />
        </View>
      ) : load.error() ? (
        <Failure error={load.error()} retry={retry} />
      ) : !preview() ? (
        <Loading />
      ) : (
        <View style={{ gap: 8 }}>
          <Hint>{deletionPeriod(preview()!.from, preview()!.to, lang())}</Hint>
          <Label>
            {preview()?.count
              ? t(
                  `各设备已传来的 ${preview()?.count} 条记录会永久删除，相关摘要一起撤下。`,
                  `Across all devices, ${preview()?.count} records will be permanently deleted and their summaries withdrawn.`,
                )
              : t("还没收到任何设备在这段时间的记录。", "No records received from any device for this period.")}
          </Label>
          <Hint>
            {t(
              "跨过起止时间的记录会整条删除。未同步来的记录和已有备份不受影响。",
              "Overlapping records are deleted in full. Unsynced records and existing backups are kept.",
            )}
          </Hint>
        </View>
      )}
    </Modal>
  );
}
