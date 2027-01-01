import { cleanup, signal, View } from "nsh";
import { CaptureHistory, type CaptureReadings } from "../CaptureHistory";
import { formatDateTime, toDayKey } from "../dates";
import { hubRequest } from "../api";
import { maintenanceErrorText } from "../maintenanceErrors";
import { modelErrorText } from "../modelStatus";
import { settingsWords } from "../words";
import { regionalLocale } from "../i18n";
import { canManage, generation as current, lang as language, t } from "../session";
import {
  Button,
  Choose,
  Copy,
  Disclosure,
  Field,
  Footer,
  Group,
  Hint,
  Label,
  Modal,
  Prose,
  Setting,
  Stack,
} from "../ui/Controls";

interface Report {
  schema: string;
  id: string;
  from: string;
  to: string;
  capture_history?: CaptureReadings;
  summary: {
    trace_count: number;
    event_count: number;
    capture_count?: number;
    incomplete: boolean;
    truncated?: boolean;
    failures: { event_id: string; operation: string; step: string; error_code: string }[];
  };
  traces: {
    run: { trace_id: string; operation: string; started_ms: number };
    events: {
      event_id: string;
      event_ms: number;
      operation: string;
      phase: string;
      outcome: string;
      attrs: {
        status?: string;
        attempt?: number;
        error_code?: string;
        recording_state?: string;
        sync_result?: string;
        button_id?: string;
      };
    }[];
  }[];
}

const operationLabels: Record<string, [string, string]> = {
  "ui.button": ["按钮操作", "Button press"],
  "audio.recording.state": ["录音状态", "Recording state"],
  "audio.recording.read_failure": ["麦克风读取失败", "Microphone read failed"],
  "sync.result": ["同步结果", "Sync result"],
  started: ["已开始", "Started"],
  stopped: ["已停止", "Stopped"],
  system_muted: ["被系统静音", "Muted by system"],
  resumed: ["已继续录音", "Recording resumed"],
  waiting: ["等待同步", "Waiting to sync"],
  revoked: ["配对已撤销", "Pairing revoked"],
  read_failed: ["音频读取失败", "Audio read failed"],
  device_lost: ["麦克风已断开", "Microphone disconnected"],
  "capture.state": ["采集状态", "Capture state"],
  "sync.upload": ["上传记录", "Upload records"],
  "audio.transcribe": ["转写录音", "Transcribe recording"],
  "plugin.run": ["运行采集插件", "Run capture plugin"],
  captured: ["已采集", "Captured"],
  processing: ["正在处理", "Processing"],
  sending: ["正在发送", "Sending"],
  acknowledged: ["已收到回执", "Receipt received"],
  recovered: ["已恢复", "Recovered"],
  skipped: ["已跳过", "Skipped"],
  interrupted: ["已中断", "Interrupted"],
  network: ["网络不可用", "Network unavailable"],
  timeout: ["等待超时", "Timed out"],
  storage: ["存储失败", "Storage failed"],
  storage_busy: ["存储正忙", "Storage busy"],
  unknown: ["原因未知", "Unknown"],
  "settings.models.test": ["测试模型连接", "Test model connection"],
  "model.call": ["模型调用", "Model call"],
  "distill.request": ["手动整理", "Manual summary"],
  ingest: ["接收上传记录", "Receive uploaded records"],
  "audio.transcript.ingest": ["保存转写", "Save transcript"],
  "agent.read": ["AI 工具读取", "AI tool read"],
  "hub.start": ["启动后台服务", "Start background service"],
  intent: ["发起", "Requested"],
  accepted: ["已接收", "Accepted"],
  attempt: ["尝试执行", "Attempt"],
  error: ["失败", "Failed"],
  failed: ["失败", "Failed"],
  succeeded: ["成功", "Succeeded"],
  abandoned: ["已中断", "Interrupted"],
  cancelled: ["已取消", "Cancelled"],
  queued: ["已排队", "Queued"],
  claimed: ["已领取", "Picked up"],
  requeued: ["重新排队", "Requeued"],
  state: ["状态更新", "Status updated"],
  invalid_input: ["数据格式无效", "Invalid input"],
  permission: ["权限不足", "Permission denied"],
};

function localMinute(date: Date) {
  return toDayKey(date) + "T" + date.toTimeString().slice(0, 5);
}

export async function diagnosticCase(
  minutes: number,
  from: string,
  to: string,
  category: string,
  generation: number,
  signal: AbortSignal,
) {
  const start = new Date(from),
    end = new Date(to);
  if (
    !minutes &&
    (!Number.isFinite(+start) ||
      !Number.isFinite(+end) ||
      localMinute(start) !== from ||
      localMinute(end) !== to ||
      start > end ||
      +end > Date.now() ||
      +end - +start > 7 * 86400000)
  )
    throw new Error("invalid_range");
  const query = { backend_generation: String(generation) };
  const range = minutes ? { minutes } : { from: start.toISOString(), to: end.toISOString() };
  const ticket = await hubRequest<{ id: string }>("/v1/diagnostic-cases", {
    method: "POST",
    query,
    body: { ...range, category },
  });
  signal.throwIfAborted();
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(ticket.id)) throw new Error("bad_response");
  const data = await hubRequest<Report>("/v1/diagnostic-cases/" + ticket.id, { query });
  signal.throwIfAborted();
  if (
    data.schema !== "tacit.diagnostic.v1" ||
    data.id !== ticket.id ||
    !Array.isArray(data.summary?.failures) ||
    !Array.isArray(data.traces)
  )
    throw new Error("bad_response");
  return data;
}

export function OperationReport() {
  const lang = language(),
    generation = current();
  const { l, working } = settingsWords(lang);
  const minutes = signal("15"),
    from = signal(localMinute(new Date(Date.now() - 3600000))),
    to = signal(localMinute(new Date())),
    category = signal("all");
  const value = signal<Report>(),
    busy = signal(false),
    error = signal("");
  const controller = new AbortController();
  cleanup(() => controller.abort());
  const enabled = () => current() === generation && canManage() && !controller.signal.aborted;
  const report = () => (enabled() ? value() : undefined);
  const ranges = [
    { value: "15", title: l("最近 15 分钟", "Last 15 minutes") },
    { value: "60", title: l("最近 1 小时", "Last hour") },
    { value: "1440", title: l("最近 24 小时", "Last 24 hours") },
    { value: "0", title: l("自选时间段", "Custom range") },
  ];
  const categories = [
    { value: "all", title: l("全部操作", "All operations") },
    { value: "capture", title: l("采集状态", "Capture state") },
    { value: "model", title: l("模型整理", "Model summaries") },
    { value: "sync", title: l("设备同步", "Device sync") },
    { value: "interaction", title: l("按钮操作", "Button presses") },
    { value: "audio", title: l("录音转写", "Transcription") },
    { value: "plugin", title: l("采集插件", "Capture plugins") },
    { value: "agent", title: l("AI 工具", "AI tools") },
  ];
  async function generate() {
    if (busy() || !enabled()) return;
    busy.set(true);
    error.set("");
    try {
      const result = await diagnosticCase(
        Number(minutes()),
        from().replace(" ", "T"),
        to().replace(" ", "T"),
        category(),
        generation,
        controller.signal,
      );
      if (enabled()) value.set(result);
    } catch (cause) {
      if (enabled())
        error.set(
          cause instanceof Error && cause.message === "invalid_range"
            ? l("请选择过去的起止时间，范围最长 7 天。", "Choose a past time range of up to seven days.")
            : maintenanceErrorText(cause, lang),
        );
    } finally {
      if (!controller.signal.aborted) busy.set(false);
    }
  }
  return (
    <Modal
      id="operation-report"
      width={720}
      title={l("报告问题", "Report a problem")}
      footer={
        <Footer label={l("关闭", "Close")}>
          {report() ? (
            <Copy value={JSON.stringify(report(), null, 2)} label={l("复制诊断包", "Copy report")} />
          ) : (
            <Button
              id="generate-report"
              kind="primary"
              label={busy() ? working : l("生成诊断包", "Generate report")}
              disabled={busy() || !enabled()}
              onPress={() => void generate()}
            />
          )}
        </Footer>
      }
    >
      {report() ? (
        <ReportBody report={report()!} capture={category() === "capture"} custom={minutes() === "0"} />
      ) : (
        <>
          <Group>
            <Setting title={l("时间范围", "Time range")}>
              <Choose
                id="report-range"
                label={l("时间范围", "Time range")}
                items={ranges}
                value={minutes()}
                change={minutes.set}
                disabled={busy()}
              />
            </Setting>
            {minutes() === "0" ? (
              <Stack>
                <Field id="report-from" label={l("开始", "Start")} value={from()} change={from.set} disabled={busy()} />
                <Field id="report-to" label={l("结束", "End")} value={to()} change={to.set} disabled={busy()} />
              </Stack>
            ) : null}
            <Setting title={l("操作类型", "Operation type")}>
              <Choose
                id="report-category"
                label={l("操作类型", "Operation type")}
                items={categories}
                value={category()}
                change={category.set}
                disabled={busy()}
              />
            </Setting>
          </Group>
          <Hint>
            {l(
              "诊断包里是操作时间、步骤、错误类别和设备状态，不含记录内容。生成后先预览，再决定要不要分享。",
              "The report has times, steps, error types, and device status. It has no record content. Preview it before sharing.",
            )}
          </Hint>
        </>
      )}
      {error() ? <Hint danger>{error()}</Hint> : null}
    </Modal>
  );
}

function ReportBody(p: { report: Report; capture: boolean; custom: boolean }) {
  const lang = language(),
    l = t,
    report = p.report,
    summary = report.summary;
  const label = (name: string) =>
    /^agent\.(append|task_status|project_rename|summarize|pause|resume)$/.test(name)
      ? l("AI 工具改动", "AI tool change")
      : Object.hasOwn(operationLabels, name)
        ? operationLabels[name]?.[lang === "zh" ? 0 : 1]
        : name;
  const clock = (ms: number) =>
    new Date(ms).toLocaleTimeString(regionalLocale(lang), {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: lang === "zh" ? "h23" : undefined,
    });

  const eventText = (event: Report["traces"][number]["events"][number]) => {
    const phase =
      event.attrs.recording_state ??
      event.attrs.sync_result ??
      (event.phase === "result" ? event.outcome : (event.attrs.status ?? event.phase));
    return [
      clock(event.event_ms),
      label(event.operation),
      (event.attrs.button_id ?? label(phase)) + (event.attrs.attempt !== undefined ? " " + event.attrs.attempt : ""),
      event.attrs.error_code ? label(event.attrs.error_code) : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  return (
    <Stack>
      <Label bold>{report.id}</Label>
      {p.capture || p.custom ? (
        <Hint>{formatDateTime(report.from, lang) + " – " + formatDateTime(report.to, lang)}</Hint>
      ) : null}
      {summary.trace_count > 0 || !summary.capture_count ? (
        <Label>
          {l(
            `${summary.trace_count} 次操作，共 ${summary.event_count} 条事件`,
            `${summary.trace_count} operations, ${summary.event_count} events`,
          )}
        </Label>
      ) : null}
      {!summary.trace_count && !summary.capture_count ? (
        <Hint danger>
          {l(
            "这段时间内，后台服务没有收到符合条件的操作，无法确认原因。",
            "The background service received no matching operations in this time range. The cause is unknown.",
          )}
        </Hint>
      ) : summary.truncated ? (
        <Hint danger>
          {l("报告已达条数上限，部分记录未列出。", "The report reached its limit. Some records were omitted.")}
        </Hint>
      ) : summary.incomplete ? (
        <Hint danger>
          {l(
            "部分操作的证据不完整，无法确认这些操作的根因。",
            "Some operations have incomplete evidence. Their cause is unconfirmed.",
          )}
        </Hint>
      ) : null}
      <Each of={summary.failures.slice(0, 5)}>
        {(item) => (
          <Setting
            title={
              item().operation === item().step
                ? label(item().step)
                : label(item().operation) + " → " + label(item().step)
            }
            detail={item().step === "model.call" ? modelErrorText(item().error_code, lang) : label(item().error_code)}
          />
        )}
      </Each>
      {summary.capture_count && report.capture_history ? (
        <CaptureHistory history={report.capture_history} lang={lang} expanded={p.capture || !report.traces.length} />
      ) : null}
      {report.traces.length ? (
        <Disclosure title={l("操作经过", "Operation history")}>
          <Each of={report.traces}>
            {(trace) => (
              <Disclosure title={clock(trace().run.started_ms) + " · " + label(trace().run.operation)}>
                <Each of={trace().events}>{(event) => <Hint>{eventText(event())}</Hint>}</Each>
              </Disclosure>
            )}
          </Each>
        </Disclosure>
      ) : null}
      <Disclosure title={l("查看诊断包", "View report")}>
        <View selectable>
          <Prose size={13}>{JSON.stringify(report, null, 2)}</Prose>
        </View>
      </Disclosure>
    </Stack>
  );
}
