import { useState } from "react";
import { api } from "../api";
import type { DistillRequest } from "../backendTypes";
import { formatTime } from "../i18n";
import { isModelErrorCode, modelErrorText } from "../modelStatus";
import { shiftDay, toDayKey } from "../dates";
import { canonicalRange } from "../localTimeline";
import { maintenanceErrorText } from "../maintenanceErrors";
import { useResource } from "../useResource";
import { requestErrorMessage, settingsWords } from "../words";
import { Message, Row, Section } from "./controls";
import { useSettings, type CatchUpReceipt, type CatchUpTask } from "./pages";

const inProgress = (request: DistillRequest) => request.status === "running" || request.status === "queued";
const requestInterval = (requests?: DistillRequest[]) => requests?.some(inProgress) ? 3_000 : 30_000;

/** Four ways to fetch or summarize what is missing. Each says what it reads, whether it repeats anything, and whether it summarizes. */
export function CatchUp() {
  const { lang, snapshot, update, ready, canManage, generation, catchUpJobs, setCatchUpJob, summaryRevision } = useSettings();
  const t = settingsWords(lang), { l } = t;
  const today = toDayKey();
  const [from, setFrom] = useState(() => shiftDay(today, -29));
  const [to, setTo] = useState(today);
  const requests = useResource(`summary-requests:${generation}`, api.requests, requestInterval, ready && canManage, summaryRevision);
  const latest = (kind: string) => requests.data?.find(request => request.kind === kind);
  const requestFailed = l("后台服务暂时无法完成操作，请重试。", "The background service couldn't complete the request. Try again.");

  function summaryStatus(request: DistillRequest) {
    const { from, to, status, progress, kind, error } = request;
    const range = from && to ? l(`${from} 至 ${to}：`, `${from} to ${to}: `) : "";
    let text: string;
    switch (status) {
      case "queued": text = l("排队中，等待后台整理", "Waiting for the background service to summarize"); break;
      case "running":
        text = progress && progress.total > 0 && progress.done < progress.total
          ? l(`正在准备，已完成 ${progress.done} 天，共 ${progress.total} 天`, `Preparing, ${progress.done.toLocaleString("en")} of ${progress.total.toLocaleString("en")} days complete`)
          : kind === "backfill" ? l("正在整理事项和每日时间线", "Summarizing tasks and daily timelines…") : l("正在整理", "Summarizing…");
        break;
      case "done":
        text = kind !== "backfill" || !progress ? l("完成", "Done") : progress.total
          ? l(`完成，整理了 ${progress.total} 天`, `Done. Summarized ${progress.total.toLocaleString("en")} ${progress.total === 1 ? "day" : "days"}`)
          : l("完成，这段日期里没有要整理的记录", "Done. No records to summarize in this date range");
        break;
      case "failed": {
        const reason = error ? isModelErrorCode(error) ? modelErrorText(error, lang) : error : l("原因不明。", "Unknown error.");
        text = l(`没有成功，${reason}`, `Failed. ${reason}`);
        break;
      }
      default: text = status;
    }
    return range + text;
  }

  async function run(task: CatchUpTask, operation: () => Promise<void | CatchUpReceipt>) {
    if (catchUpJobs[task]?.running) return;
    setCatchUpJob(task, { running: true });
    try {
      const receipt = await operation();
      setCatchUpJob(task, { receipt: receipt || undefined });
    } catch (failure) {
      setCatchUpJob(task, { error: task === "backfill" ? requestErrorMessage(failure, lang, requestFailed) : maintenanceErrorText(failure, lang) });
    }
  }

  function sourceName(source: string) {
    if (source === "agent-sessions") return l("AI 会话", "AI sessions");
    if (source === "browser") return l("浏览器", "Browser");
    return snapshot?.extensionSources?.items.find(item => item.id === source)?.name ?? source;
  }

  function importStatus(receipt: CatchUpReceipt) {
    const time = formatTime(receipt.finished_at, lang);
    const accepted = receipt.accepted.toLocaleString(lang);
    const failed = receipt.failed.map(sourceName);
    const summary = receipt.summaryError ?? "";
    return l(`${time} 完成，新增 ${accepted} 条${failed.length ? `，${failed.join("、")}没有成功` : ""}${summary && `，${summary}`}`,
      `Finished at ${time}, ${accepted} new ${receipt.accepted === 1 ? "record" : "records"}${failed.length ? `. Could not read ${failed.join(", ")}.` : ""}${summary && ` ${summary}`}`);
  }

  function operation(task: CatchUpTask, title: string, note: string, verb: string, start: () => Promise<void | CatchUpReceipt>, summary?: DistillRequest) {
    const job = catchUpJobs[task];
    // What this run did, then how the summary it asked for is going: the Mac shows both lines.
    const waiting = summary && inProgress(summary);
    return <Row title={title} detail={<>{note}
      {job?.error ? <span className="settings-result attention" role="alert">{job.error}</span>
        : job?.receipt ? <span className={job.receipt.failed.length || job.receipt.summaryError ? "settings-result attention" : "settings-result"} role="status">
          {importStatus(job.receipt)}</span>
        : job && !job.running && !summary && task !== "backfill" && <span className="settings-result" role="status">{l("导入完成", "Import finished")}</span>}
      {job?.running && task !== "backfill" && <span className="settings-result" role="status">{task === "sync" ? l("正在同步…", "Syncing…") : l("正在导入…", "Importing…")}</span>}
      {summary && <span className={summary.status === "failed" ? "settings-result attention" : "settings-result"} role="status">{task === "sync" ? l(`整理：${summaryStatus(summary)}`, `Summary: ${summaryStatus(summary)}`) : summaryStatus(summary)}</span>}</>}>
      {task === "backfill" && <span className="date-range" role="group" aria-label={l("日期范围", "Date range")}>
        <input type="date" aria-label={l("从", "From")} value={from} max={to || today} disabled={!canManage} onChange={event => setFrom(event.target.value)} />
        <span className="settings-value">{l("至", "to")}</span>
        <input type="date" aria-label={l("至", "To")} value={to} min={from} max={today} disabled={!canManage} onChange={event => setTo(event.target.value)} />
      </span>}
      <button type="button" className="button" onClick={() => void run(task, start)}
        disabled={!ready || !!job?.running || (task === "backfill" && (waiting || !canManage || !from || !to || from > to || to > today))}>
        {job?.running ? l("进行中…", "In progress…") : verb}</button>
    </Row>;
  }

  const load = l("导入", "Import");
  return <Section>
    {snapshot?.extensionSources?.available === false && <Message attention>{l("安装不完整，AI 会话和浏览器等数据源暂时不能运行。重新安装 Tacit 就能修好。",
      "Reinstall Tacit to restore sources such as AI sessions and browser history.")}</Message>}
    {operation("sync", l("重新读取已开启的来源", "Read enabled sources again"),
      l("读一次所有开着的数据源，已有的不会重复，然后整理一轮。", "Reads every enabled source once, skips what’s already saved, then summarizes."),
      l("重新读取", "Read again"), async () => {
        const { snapshot, receipt } = await api.syncAll();
        update(snapshot);
        try {
          await api.requestSummary({ kind: "round" });
          return receipt;
        } catch (failure) {
          return { ...receipt, summaryError: requestErrorMessage(failure, lang, l("整理没能开始，请稍后重试。", "Summarizing couldn't start. Try again shortly.")) };
        }
      }, latest("round"))}
    {operation("recent", l("重新导入最近 7 天", "Reimport the past 7 days"),
      l("重新读一遍 7 天内的 AI 会话和浏览器，只补上漏掉的，按平常的节奏整理。",
        "Rereads the past 7 days of AI sessions and browser history and adds only what’s missing. Summarized on the usual schedule."),
      load, () => api.importHistory("recent"))}
    {operation("all", l("导入全部历史", "Import all history"),
      l("导入能读到的全部 AI 会话和浏览器历史，可能要几分钟。已有的不会重复，也不会自动整理。",
        "Imports all available AI sessions and browser history, which can take a few minutes. Skips what’s already saved and doesn’t summarize."),
      load, () => api.importHistory("all"))}
    {operation("backfill", l("整理启用前的历史", "Summarize earlier history"),
      l("把所选日期里还没整理过的记录交给 AI 模型整理。", "Sends unsummarized records from the selected dates to your AI model."),
      l("整理", "Summarize"), async () => {
        await api.requestSummary({ kind: "backfill", ...canonicalRange(from, to, await api.hubTimeZone()) });
      }, latest("backfill"))}
    {requests.error != null && <Message attention>{requestErrorMessage(requests.error, lang, requestFailed)}</Message>}
    {ready && !canManage && <Message>{l("整理远端后台的历史记录需要直连。", "Connect directly to the remote background service to summarize earlier history.")}</Message>}
  </Section>;
}
