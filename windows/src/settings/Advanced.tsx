import { onMac } from "../bridge";
import { api } from "../api";
import { DiagnosticsPreview } from "../report/DiagnosticsPreview";
import { OperationReport } from "../report/OperationReport";
import { reportWords } from "../report/words";
import { lang, present, remote, status, t } from "../session";
import { Button, Failure, Group, Setting } from "../ui/Controls";
import { action } from "../useResource";
import { settingsWords } from "../words";
import { Link } from "./controls";
import { TextRecords } from "./TextRecords";

export function Advanced() {
  const w = settingsWords(lang()),
    r = reportWords(lang()),
    folder = action();
  const problem = () => {
    const hub = status()?.hub;
    return hub?.state === "failed" ? hub.message : undefined;
  };
  return (
    <>
      <Group rows title={t("数据管理", "Data management")}>
        <Link
          icon="database"
          title={t("数据库备份与验证", "Database backup and verification")}
          to={{ page: "fullBackup" }}
        />
        {!remote() ? <TextRecords /> : null}
        <Setting
          icon="folder"
          title={remote() ? t("本机数据存储位置", "Data folder on this computer") : t("数据存储位置", "Data folder")}
        >
          <Button
            disabled={folder.busy()}
            label={onMac() ? t("在访达中显示", "Show in Finder") : t("在资源管理器中显示", "Show in File Explorer")}
            onPress={() => void folder.run(api.openDataFolder)}
          />
        </Setting>
        <Failure error={folder.error()} />
      </Group>
      <Group rows separated title={t("服务与诊断", "Services and diagnostics")}>
        <Link icon="cpu" title={w.background} to={{ page: "backend" }} detail={problem()} attention={!!problem()} />
        <Link icon="list-bullets" title={w.runLog} to={{ page: "runLog" }} />
        <Setting icon="pulse" title={r.diagnostics} detail={r.diagnosticsNote}>
          {!status()?.remote?.frozen && !status()?.remote?.recovery ? (
            <Button id="report-problem" label={r.reportProblem} onPress={() => present(() => <OperationReport />)} />
          ) : null}
          <Button
            id="preview-diagnostics"
            label={r.previewAndCopy}
            onPress={() => present(() => <DiagnosticsPreview />)}
          />
        </Setting>
      </Group>
    </>
  );
}
