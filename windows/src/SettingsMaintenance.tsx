import { useState } from "react";
import { api, native } from "./api";
import type { StatusSnapshot } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { shiftDay, toDayKey } from "./dates";
import { DelayedMessage } from "./DelayedMessage";
import type { Lang } from "./i18n";
import { maintenanceErrorText } from "./maintenanceErrors";
import { canonicalRange } from "./localTimeline";
import { CopyButton, Row, Section } from "./SettingsControls";
import { SettingsFreeSpace } from "./SettingsFreeSpace";
import { SettingsIncrementalBackup } from "./SettingsIncrementalBackup";
import { SettingsHistoryBackup } from "./SettingsHistoryBackup";
import { OperationReport } from "./OperationReport";
import { SettingsRunLog } from "./SettingsRunLog";
import type { OpenAuditTarget } from "./settingsTypes";
import { settingsWords } from "./words";
import { useResource } from "./useResource";

export function SettingsMaintenance({ lang, snapshot, update, viewerEpoch, openAuditTarget, onViewerCacheCleared }: {
  lang: Lang; snapshot?: StatusSnapshot; viewerEpoch: number; update: (value: StatusSnapshot) => void; openAuditTarget: OpenAuditTarget; onViewerCacheCleared: () => void;
}) {
  const t = settingsWords(lang);
  const { l } = t;
  const today = toDayKey();
  const [from, setFrom] = useState(() => shiftDay(today, -29));
  const [to, setTo] = useState(today);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<{ task: string; text: string }>();
  const [preview, setPreview] = useState<{ title: string; value: string; backup?: boolean }>();
  const [dataBackup, setDataBackup] = useState<{ path: string; records: number }>();
  const [reporting, setReporting] = useState(false);
  const [logs, setLogs] = useState(false);
  const [revision, refresh] = useState(0);
  const ready = snapshot?.hub.state === "running";
  const { data: requests } = useResource("maintenance-requests", api.requests, 5_000, ready && !logs, revision);
  const backfill = requests?.find(request => request.kind === "backfill");
  const round = requests?.find(request => request.kind === "round");
  const statusText = { queued: l("已排队", "Queued"), running: l("正在整理…", "Summarizing…"), done: l("整理完成", "Summaries updated"), failed: l("整理未完成", "Summarizing did not finish") };
  const pending = (status?: string) => status === "running" || status === "queued";

  async function run(task: string, operation: () => Promise<void>) {
    setBusy(task);
    setError(undefined);
    setMessage(undefined);
    try { await operation(); }
    catch (failure) {
      setError(maintenanceErrorText(failure, lang));
    } finally { setBusy(undefined); }
  }

  async function showDiagnostic() {
    const [local, service] = await Promise.all([api.diagnostics(), ready ? api.serviceStatus().catch(() => null) : null]);
    const diagnostics = {
      ...local,
      ...(service && {
        saved_records: service.records?.total, model_tokens_used_today: service.llm_today?.used_tokens,
        ...(service.distill.config_error && { model_configuration: "config_error" }),
        ...(service.distill.last_error && { model_error: service.distill.last_error.error }),
      }),
    };
    setPreview({ title: l("诊断信息", "Diagnostics"), value: JSON.stringify(diagnostics, null, 2) });
  }

  function importHistory(range: "recent" | "all") {
    void run(range, async () => {
      await api.importHistory(range);
      setMessage({ task: range, text: l("导入完成", "Import finished") });
    });
  }

  if (logs) return <SettingsRunLog key={viewerEpoch} lang={lang} ready={ready} back={() => setLogs(false)} openAuditTarget={openAuditTarget} />;
  return <>
    <Section>
      <Row title={t.runLog}><button type="button" className="text-button" onClick={() => setLogs(true)}>{l("打开", "Open")}</button></Row>
      <Row title={l("诊断信息", "Diagnostics")}>
        {ready && (snapshot?.remote?.mode !== "remote" || snapshot.remote.role === "admin") &&
          <button type="button" className="text-button" onClick={() => setReporting(true)}>{l("报告问题","Report a problem")}</button>}
        <button type="button" className="text-button" disabled={!!busy} onClick={() => void run("diagnostic", showDiagnostic)}>{t.copy}</button>
        <button type="button" className="text-button" disabled={!!busy} onClick={() => void run("logs", api.logs)}>{t.openLogs}</button>
      </Row>
    </Section>
    <Section>
      <Row title={l("立即同步全部", "Sync all now")}
        detail={<>{l("发送待保存的记录，读取开启的数据源，再整理一轮。", "Send pending records, read enabled sources, and summarize afterward.")}
          <br />{l("包括 AI 会话、浏览器和窗口记录，跳过已有记录。", "Includes AI sessions, browsers, and window activity. Skips duplicates.")}
          {round && <RunResult text={statusText[round.status]} error={round.status === "failed"} />}</>}>
        <button type="button" className="text-button" disabled={!ready || !!busy || snapshot?.paused || pending(round?.status)}
          onClick={() => void run("sync", async () => {
            update(await api.syncAll());
            await api.requestSummary({ kind: "round" });
            refresh(n => n + 1);
          })}>{busy === "sync" ? t.working : l("同步", "Sync")}</button>
      </Row>
    </Section>
    <Section>
      <Row title={l("重新导入最近 7 天", "Reimport the last 7 days")}
        detail={<>{l("重读 7 天内的 AI 会话和浏览器历史，补上漏掉的记录。", "Read the last 7 days of AI sessions and browser history to fill gaps.")}
          <br />{l("跳过已有记录，按平常的节奏整理。", "Skips duplicates and summarizes on the usual schedule.")}
          {message?.task === "recent" && <RunResult text={message.text} />}</>}>
        <button type="button" className="text-button" disabled={!ready || !!busy || snapshot?.paused} onClick={() => importHistory("recent")}>{busy === "recent" ? t.working : l("导入", "Import")}</button>
      </Row>
    </Section>
    <Section>
      <Row title={l("导入全部历史", "Import all history")}
        detail={<>{l("导入能读到的全部 AI 会话和浏览器历史，之后可以搜索。", "Import all available AI sessions and browser history for search.")}
          <br />{l("跳过已有记录，之后可选日期整理。", "Skips duplicates. Choose dates to summarize afterward.")}
          {message?.task === "all" && <RunResult text={message.text} />}</>}>
        <button type="button" className="text-button" disabled={!ready || !!busy || snapshot?.paused} onClick={() => importHistory("all")}>{busy === "all" ? t.working : l("导入", "Import")}</button>
      </Row>
    </Section>
    <Section>
      <Row title={l("整理启用前的历史", "Summarize earlier history")}
        detail={<>{l("整理所选日期里的历史，生成事项、项目和每日时间线。", "Summarize the selected dates into tasks, projects, and daily timelines.")}
          <br />{l("读取已有记录，跳过已经整理的内容，会调用 AI 模型。", "Reads existing records, skips previous summaries, and calls the configured AI models.")}
          {backfill && <RunResult text={statusText[backfill.status]} error={backfill.status === "failed"} />}</>}>
        <button type="button" className="text-button" disabled={!ready || !from || !to || from > to || to > today || !!busy || pending(backfill?.status)}
          onClick={() => void run("backfill", async () => {
            const range = canonicalRange(from, to, await api.hubTimeZone());
            await api.requestSummary({ kind: "backfill", ...range });
            refresh(n => n + 1);
          })}>
          {busy === "backfill" ? t.working : l("整理", "Summarize")}
        </button>
      </Row>
      <Row title={l("日期范围", "Date range")}>
        <input type="date" aria-label={l("开始日期", "Start date")} value={from} max={to || today} onChange={event => setFrom(event.target.value)} />
        <span className="row-sub">{l("至", "to")}</span>
        <input type="date" aria-label={l("结束日期", "End date")} value={to} min={from} max={today} onChange={event => setTo(event.target.value)} />
      </Row>
    </Section>
    <SettingsFreeSpace key={snapshot?.remote?.generation ?? 0} lang={lang} onViewerCacheCleared={onViewerCacheCleared} />
    <Section title={l("数据与备份", "Data and backups")} footer={l(
      "请把密钥存进密码管理器，和数据备份分开保存。",
      "Save the key in a password manager, separate from your data backup.",
    )}>
      {snapshot?.remote?.mode !== "remote" && <SettingsIncrementalBackup lang={lang} completed={onViewerCacheCleared} />}
      {snapshot?.remote?.mode !== "remote" && <Row title={l("整库备份", "Full data backup")} detail={<>{l(
        "生成一个新的版本化备份目录，包含加密文字记录和整理配置。服务端模式下会包含加密密钥文件。原始录音需要另外备份。",
        "Create a new versioned folder with encrypted text records and summarization settings. Server mode also includes its encrypted key file. Back up original audio separately.",
      )}{dataBackup && <><br /><span className="row-sub">{l("最近备份", "Latest backup")} <code>{dataBackup.path}</code> · {dataBackup.records.toLocaleString(lang === "zh" ? "zh-CN" : "en-US")} {l("条记录", "records")}</span></>}</>}>
        <button type="button" className="text-button" disabled={!native || !!busy} onClick={() => void run("data-backup", async () => {
          const parent = await api.pickBackupDestination();
          if (!parent) return;
          const result = await api.createBackup(parent);
          setDataBackup({ path: result.path, records: result.records });
          setMessage({ task: "data-backup", text: l("备份完成", "Backup finished") });
        })}>{busy === "data-backup" ? t.working : l("备份…", "Back up…")}</button>
      </Row>}
      {snapshot?.remote?.mode !== "remote" && message?.task === "data-backup" && <p className="settings-message" role="status">{message.text}</p>}
      <Row title={l("密钥备份", "Key backup")}>
        <button type="button" className="text-button" disabled={!!busy} onClick={() => void run("backup", async () => {
          setPreview({ title: l("Tacit 密钥备份", "Tacit key backup"), value: await api.exportKeys(), backup: true });
        })}>{l("导出", "Export")}</button>
      </Row>
      <SettingsHistoryBackup lang={lang} />
    </Section>
    {error && <p className="settings-message attention" role="alert">{error}</p>}
    {!!busy && <DelayedMessage text={t.working} />}
    {reporting && ready && (snapshot?.remote?.mode !== "remote" || snapshot.remote.role === "admin") &&
      <OperationReport key={`${viewerEpoch}/${snapshot?.remote?.generation ?? 0}`} lang={lang}
        generation={snapshot?.remote?.generation ?? 0} close={() => setReporting(false)} />}
    {preview && <ConfirmDialog title={preview.title} close={() => setPreview(undefined)}>
      {preview.backup && <p>{l("请把密钥存进密码管理器，和数据备份分开保存。", "Save the key in a password manager, separate from your data backup.")}</p>}
      <pre className="settings-code settings-preview">{preview.value}</pre>
      <div className="dialog-actions"><button type="button" autoFocus className="text-button neutral" onClick={() => setPreview(undefined)}>{t.close}</button>
        <CopyButton lang={lang} value={preview.value} />
      </div>
    </ConfirmDialog>}
  </>;
}

function RunResult({ text, error }: { text: string; error?: boolean }) {
  return <span className={"settings-result" + (error ? " attention" : "")} role="status">{text}</span>;
}
