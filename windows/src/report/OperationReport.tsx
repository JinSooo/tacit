import { useEffect, useRef, useState } from "react";
import { CaptureHistory, type CaptureReadings } from "../CaptureHistory";
import { formatDateTime, toDayKey } from "../dates";
import { hubRequest } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { Row } from "../settings/controls";
import { CopyButton } from "../ui/CopyButton";
import { maintenanceErrorText } from "../maintenanceErrors";
import { modelErrorText } from "../modelStatus";
import { settingsWords } from "../words";
import { regionalLocale, type Lang } from "../i18n";

interface Report {
  schema: string;
  id: string;
  from: string;
  to: string;
  capture_history?: CaptureReadings;
  summary: { trace_count: number; event_count: number; capture_count?: number; incomplete: boolean; truncated?: boolean;
    failures: { event_id: string; operation: string; step: string; error_code: string }[] };
  traces: { run: { trace_id: string; operation: string; started_ms: number };
    events: { event_id: string; event_ms: number; operation: string; phase: string; outcome: string;
      attrs: { status?: string; attempt?: number; error_code?: string; recording_state?: string; sync_result?: string; button_id?: string } }[] }[];
}

const operationLabels: Record<string,[string,string]> = {
  "ui.button":["按钮操作","Button press"],
  "audio.recording.state":["录音状态","Recording state"],
  "audio.recording.read_failure":["麦克风读取失败","Microphone read failed"],
  "sync.result":["同步结果","Sync result"],
  started:["已开始","Started"], stopped:["已停止","Stopped"], system_muted:["被系统静音","Muted by system"],
  resumed:["已继续录音","Recording resumed"], waiting:["等待同步","Waiting to sync"], revoked:["配对已撤销","Pairing revoked"],
  read_failed:["音频读取失败","Audio read failed"], device_lost:["麦克风已断开","Microphone disconnected"],
  "capture.state":["采集状态","Capture state"],
  "sync.upload":["上传记录","Upload records"],
  "audio.transcribe":["转写录音","Transcribe recording"],
  "plugin.run":["运行采集插件","Run capture plugin"],
  "captured":["已采集","Captured"],
  "processing":["正在处理","Processing"],
  "sending":["正在发送","Sending"],
  "acknowledged":["已收到回执","Receipt received"],
  "recovered":["已恢复","Recovered"],
  "skipped":["已跳过","Skipped"],
  "interrupted":["已中断","Interrupted"],
  "network":["网络不可用","Network unavailable"],
  "timeout":["等待超时","Timed out"],
  "storage":["存储失败","Storage failed"],
  "storage_busy":["存储正忙","Storage busy"],
  "unknown":["原因未知","Unknown"],
  "settings.models.test":["测试模型连接","Test model connection"], "model.call":["模型调用","Model call"],
  "distill.request":["手动整理","Manual summary"], ingest:["接收上传记录","Receive uploaded records"],
  "audio.transcript.ingest":["保存转写","Save transcript"], "agent.read":["AI 工具读取","AI tool read"], "hub.start":["启动后台服务","Start background service"],
  intent:["发起","Requested"], accepted:["已接收","Accepted"], attempt:["尝试执行","Attempt"],
  error:["失败","Failed"], failed:["失败","Failed"], succeeded:["成功","Succeeded"], abandoned:["已中断","Interrupted"],
  cancelled:["已取消","Cancelled"], queued:["已排队","Queued"], claimed:["已领取","Picked up"], requeued:["重新排队","Requeued"],
  state:["状态更新","Status updated"], invalid_input:["数据格式无效","Invalid input"], permission:["权限不足","Permission denied"],
};

function localMinute(date: Date) {
  return toDayKey(date) + "T" + date.toTimeString().slice(0,5);
}

export function OperationReport({ lang, generation, close }: { lang: Lang; generation: number; close: () => void }) {
  const { l, working } = settingsWords(lang);
  const label = (name: string) => /^agent\.(append|task_status|project_rename|summarize|pause|resume)$/.test(name)
    ? l("AI 工具改动", "AI tool change") : Object.hasOwn(operationLabels, name) ? operationLabels[name]?.[lang === "zh" ? 0 : 1] : name;
  const clock = (ms: number) => new Date(ms).toLocaleTimeString(regionalLocale(lang),
    { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: lang === "zh" ? "h23" : undefined });
  const [minutes,setMinutes] = useState(15);
  const [from,setFrom] = useState(() => localMinute(new Date(Date.now()-3_600_000)));
  const [to,setTo] = useState(() => localMinute(new Date()));
  const [category,setCategory] = useState("all");
  const [report,setReport] = useState<Report>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const active = useRef<AbortController>(undefined);
  useEffect(() => () => active.current?.abort(), []);
  async function generate() {
    setError("");
    const start = new Date(from), end = new Date(to);
    if (!minutes && (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) ||
        localMinute(start) !== from || localMinute(end) !== to || start > end || end.getTime() > Date.now() ||
        end.getTime()-start.getTime() > 7*86_400_000)) {
      setError(l("请选择过去的起止时间，范围最长 7 天。","Choose a past time range of up to seven days."));
      return;
    }
    setBusy(true);
    const request = new AbortController();
    active.current = request;
    try {
      const query = {backend_generation:String(generation)};
      const range = minutes ? {minutes} : {from:start.toISOString(), to:end.toISOString()};
      const ticket = await hubRequest<{ id: string }>("/v1/diagnostic-cases", { method:"POST", query, body:{...range,category} });
      request.signal.throwIfAborted();
      if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(ticket.id)) throw new Error("bad_response");
      const data = await hubRequest<Report>(`/v1/diagnostic-cases/${ticket.id}`,{query});
      request.signal.throwIfAborted();
      if (data.schema !== "tacit.diagnostic.v1" || data.id !== ticket.id || !Array.isArray(data.summary?.failures) || !Array.isArray(data.traces)) throw new Error("bad_response");
      setReport(data);
    } catch (cause) {
      if (!request.signal.aborted) setError(maintenanceErrorText(cause, lang));
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }
  const json = report && JSON.stringify(report, null, 2);
  return <ConfirmDialog title={l("报告问题","Report a problem")} close={close}>
    {!report ? <>
      <Row title={<label htmlFor="report-range">{l("时间范围","Time range")}</label>}>
        <select id="report-range" disabled={busy} value={minutes} onChange={e => setMinutes(Number(e.target.value))}>
          <option value={15}>{l("最近 15 分钟","Last 15 minutes")}</option>
          <option value={60}>{l("最近 1 小时","Last hour")}</option>
          <option value={1440}>{l("最近 24 小时","Last 24 hours")}</option>
          <option value={0}>{l("自选时间段","Custom range")}</option>
        </select></Row>
      {!minutes && <>
        <Row title={<label htmlFor="report-from">{l("开始","Start")}</label>}>
          <input id="report-from" type="datetime-local" value={from} disabled={busy} onChange={e => setFrom(e.target.value)} /></Row>
        <Row title={<label htmlFor="report-to">{l("结束","End")}</label>}>
          <input id="report-to" type="datetime-local" value={to} disabled={busy} onChange={e => setTo(e.target.value)} /></Row>
      </>}
      <Row title={<label htmlFor="report-category">{l("操作类型","Operation type")}</label>}>
        <select id="report-category" disabled={busy} value={category} onChange={e => setCategory(e.target.value)}>
          <option value="all">{l("全部操作","All operations")}</option>
          <option value="capture">{l("采集状态","Capture state")}</option>
          <option value="model">{l("模型整理","Model summaries")}</option>
          <option value="sync">{l("设备同步","Device sync")}</option>
          <option value="interaction">{l("按钮操作","Button presses")}</option>
          <option value="audio">{l("录音转写","Transcription")}</option>
          <option value="plugin">{l("采集插件","Capture plugins")}</option>
          <option value="agent">{l("AI 工具","AI tools")}</option>
        </select></Row>
      <p className="muted">{l(
        "诊断包里是操作时间、步骤、错误类别和设备状态，不含记录内容。生成后先预览，再决定要不要分享。",
        "The report has times, steps, error types, and device status. It has no record content. Preview it before sharing.")}</p>
    </> : <>
      <code aria-label={l(`诊断编号 ${report.id}`, `Report ID ${report.id}`)}>{report.id}</code>
      {(category === "capture" || minutes === 0) && <p>{formatDateTime(report.from, lang)} – {formatDateTime(report.to, lang)}</p>}
      {(report.summary.trace_count > 0 || !report.summary.capture_count) && <p>{l(`${report.summary.trace_count} 次操作，共 ${report.summary.event_count} 条事件`,
        `${report.summary.trace_count} operations, ${report.summary.event_count} events`)}</p>}
      {!report.summary.trace_count && !report.summary.capture_count ? <p className="attention">{l("这段时间内，后台服务没有收到符合条件的操作，无法确认原因。","The background service received no matching operations in this time range. The cause is unknown.")}</p> :
        report.summary.truncated ? <p className="attention">{l("报告已达条数上限，部分记录未列出。","The report reached its limit. Some records were omitted.")}</p> :
        report.summary.incomplete && <p className="attention">{l("部分操作的证据不完整，无法确认这些操作的根因。","Some operations have incomplete evidence. Their cause is unconfirmed.")}</p>}
      {report.summary.failures.slice(0,5).map(f => <p key={f.event_id}>
        {f.operation === f.step ? label(f.step) : `${label(f.operation)} → ${label(f.step)}`}<br/>
        {f.step === "model.call" ? modelErrorText(f.error_code,lang) : label(f.error_code)}</p>)}
      {!!report.summary.capture_count && report.capture_history &&
        <CaptureHistory history={report.capture_history} lang={lang} expanded={category === "capture" || !report.traces.length} />}
      {report.traces.length > 0 && <details><summary>{l("操作经过","Operation history")}</summary>
        <div className="operation-report-events">{report.traces.map(trace => <details key={trace.run.trace_id}>
          <summary>{clock(trace.run.started_ms)} · {label(trace.run.operation)}</summary>
          <ol>{trace.events.map(event => {
            const phase = event.attrs.recording_state ?? event.attrs.sync_result ?? (event.phase === "result" ? event.outcome : event.attrs.status ?? event.phase);
            return <li key={event.event_id}>{clock(event.event_ms)} · {label(event.operation)} · {event.attrs.button_id ?? label(phase)}
              {event.attrs.attempt !== undefined && ` ${event.attrs.attempt}`}{event.attrs.error_code && ` · ${label(event.attrs.error_code)}`}</li>;
          })}</ol>
        </details>)}</div>
      </details>}
      <details><summary>{l("查看诊断包","View report")}</summary><pre className="settings-code settings-preview operation-report-json">{json}</pre></details>
    </>}
    {error && <p role="alert" className="attention">{error}</p>}
    <div className="dialog-actions">
      <button type="button" className="button" onClick={close}>{l("关闭","Close")}</button>
      {json ? <CopyButton lang={lang} text={json} className="button primary" label={l("复制诊断包","Copy report")} /> :
        <button type="button" className="button primary" disabled={busy} onClick={() => void generate()}>{busy ? working : l("生成诊断包","Generate report")}</button>}
    </div>
  </ConfirmDialog>;
}
