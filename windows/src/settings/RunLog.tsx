import { useCallback, useState } from "react";
import { hubRequest } from "../api";
import type { Lang } from "../i18n";
import { modelErrorText } from "../modelStatus";
import { LogDays, LogFooter, LogHeader, LogRow, missingSnapshot, RunSnapshot, useLogPage, type LogPage } from "../report/LogRows";
import { reportWords } from "../report/words";
import { Segmented } from "../ui/Segmented";
import { ToolbarItems } from "../ui/Toolbar";
import { AuditPage } from "./Audit";
import { Message, Select } from "./controls";
import { useSettings } from "./pages";

type Tab = "models" | "reads" | "background";
type Call = {
  id: string; at: string; task: string | null; model: string | null; error: string | null; ms: number | null;
  input_tokens: number | null; output_tokens: number | null;
  application_state: string; provider_state: string; validation_state: string; content_state: string;
};
const modelPage = async (cursor?: string): Promise<LogPage<Call>> => {
  const page = await hubRequest<{ calls: Call[]; next_cursor: string | null }>("/v1/runtime/models", { query: cursor ? { cursor } : {} });
  return { entries: page.calls, next: page.next_cursor };
};

export function RunLogPage() {
  const { lang, ready } = useSettings();
  const { l } = reportWords(lang);
  const [tab, choose] = useState<Tab>("models");
  return <>
    <ToolbarItems place="settings"><Segmented label={l("运行记录类型", "Run log type")} value={tab} change={choose} options={[
      { value: "models", label: l("模型整理", "Model summaries") }, { value: "reads", label: l("AI 工具读取", "AI tool reads") },
      { value: "background", label: l("后台运行", "Background activity") },
    ]} /></ToolbarItems>
    {!ready ? <Message attention>{l("连不上后台服务", "Can't reach the background service")}</Message>
      : tab === "models" ? <ModelLog lang={lang} /> : tab === "reads" ? <AuditPage /> : <BackgroundLog lang={lang} />}
  </>;
}

const taskTitles: Record<string, [string, string]> = {
  assign: ["整理活动", "Summarize activities"], thread_digest: ["整理事项", "Summarize tasks"], thread_brief: ["事项摘要", "Task summary"],
  classify: ["判断归属", "Classify activities"], dedupe: ["合并事项", "Merge tasks"], project: ["项目进展", "Project progress"],
  project_brief: ["项目摘要", "Project summary"], day: ["每日时间线", "Daily timeline"], day_polish: ["润色时间线", "Polish timeline"],
  day_brief: ["当天概述", "Day overview"], conversation_summary: ["对话总结", "Conversation summary"],
  connection_test: ["测试连接", "Test connection"], ask: ["问一问", "Ask"],
};

function modelResult(call: Call, lang: Lang) {
  const { l } = reportWords(lang);
  if (call.application_state === "discarded") return l("记录已变化，未采用", "Records changed, result discarded");
  if (call.application_state === "applied") return l("已用于更新", "Applied");
  if (call.error) return l("失败", "Failed");
  if (call.application_state === "unknown") return call.validation_state === "passed" ? l("调用成功，采用情况未记录", "Call succeeded, application status unavailable") : l("调用失败", "Call failed");
  if (call.validation_state === "passed") return l("校验通过，待确认采用", "Validation passed, awaiting application");
  if (call.provider_state === "sending") return l("等待模型返回", "Waiting for the model");
  if (call.provider_state === "returned") return l("已返回，校验未通过", "Response received, validation failed");
  return l("准备发送", "Preparing to send");
}

function ModelLog({ lang }: { lang: Lang }) {
  const { l } = reportWords(lang);
  const [expanded, setExpanded] = useState<string>();
  const { page, error, more, busy, hold } = useLogPage(modelPage, 30_000);
  return <>
    <LogHeader note={l(
      "正文在本机保存 7 天。删除任一历史记录时，所有调用正文会一并清空，时间和状态保留。",
      "Call content is saved locally for 7 days. Deleting any record clears all call content and keeps times and statuses.")} />
    <LogDays lang={lang} entries={page?.entries ?? []} renderDay={rows => rows.map(call => {
      const open = expanded === call.id;
      const label = call.task === null ? l("早期调用", "Earlier call") :
        l(...(taskTitles[call.task] ?? ["模型整理", "Summarize with model"]));
      const elapsed = call.ms == null ? l("进行中", "In progress") : call.ms < 1000 ? Math.trunc(call.ms) + " ms" :
        l(`${(call.ms / 1000).toFixed(1)} 秒`, `${(call.ms / 1000).toFixed(1)} sec`);
      const routine = call.application_state === "applied" ||
        (call.application_state === "unknown" && !call.error && call.validation_state === "passed");
      const result = modelResult(call, lang), comma = l("，", ", ");
      return <LogRow key={call.id} title={label} at={call.at} lang={lang} open={open} toggle={() => {
        setExpanded(open ? undefined : call.id);
        hold(!open);
      }} description={<>{call.model ?? l("模型未记录", "Model unknown")}{comma}{elapsed}
        <span className={routine ? "visually-hidden" : call.error ? "attention" : undefined}>{comma}{result}</span></>}>
        <ModelDetails call={call} lang={lang} />
      </LogRow>;
    })} />
    <LogFooter lang={lang} error={error} pending={!page && !error} busy={busy} next={page?.next} more={more}
      empty={!page?.entries.length ? l("还没有模型调用", "No model calls yet") : undefined} />
  </>;
}

function ModelDetails({ call, lang }: { call: Call; lang: Lang }) {
  const { l } = reportWords(lang);
  const quantity = (count?: number | null) => count == null ? l("未知", "Unknown")
    : `${count.toLocaleString(lang)} ${lang === "en" && count !== 1 ? "tokens" : "token"}`;
  const provider = call.provider_state === "returned" ? l("已返回", "Received") :
    call.provider_state === "sending" ? l("等待中", "Waiting") : l("失败或未发送", "Failed or unsent");
  const validation = call.validation_state === "passed" ? l("通过", "Passed") :
    call.validation_state === "failed" ? l("未通过", "Failed") : l("未记录", "Not recorded");
  return <>
    <dl className="call-fields">
      <div><dt>{l("输入", "Input")}</dt><dd>{quantity(call.input_tokens)}</dd></div>
      <div><dt>{l("输出", "Output")}</dt><dd>{quantity(call.output_tokens)}</dd></div>
      <div><dt>{l("模型响应", "Response")}</dt><dd>{provider}</dd></div>
      <div><dt>{l("校验", "Validation")}</dt><dd>{validation}</dd></div>
    </dl>
    {call.error && <p className="attention">{modelErrorText(call.error, lang)}</p>}
    {call.content_state === "not_recorded" ? <p className="muted">{missingSnapshot(call.content_state, lang)}</p> : <RunSnapshot id={call.id} lang={lang} />}
  </>;
}

type BackgroundEvent = { at?: string; step?: string; code?: string; category?: string; location?: string; ok?: boolean | number; [key: string]: unknown };
type LogSource = "hub" | "distill" | "collector";
const eventTitles: Record<string, [string, string]> = {
  assign: ["判断活动归属", "Group activities"], classify: ["判断活动归属", "Group activities"], digest: ["整理事项", "Summarize tasks"],
  projects: ["更新项目进展", "Update project progress"], day: ["更新时间线", "Update the timeline"], day_polish: ["更新时间线", "Update the timeline"],
  today: ["更新时间线", "Update the timeline"], conversations: ["总结对话", "Summarize conversations"], storage_busy: ["记录库正忙", "Record storage is busy"],
  started: ["开始采集", "Activity capture started"], outbox_degraded: ["暂时无法加密保存待发送记录", "Encrypted storage for pending records is temporarily unavailable"],
  outbox_dropped: ["部分待发送记录已丢弃", "Some pending records were discarded"], status_write_failed: ["无法保存运行状态", "Couldn't save the runtime status"],
  audio_worker_launch_failed: ["无法启动转写", "Couldn't start transcription"], audio_worker_exit: ["转写已停止", "Transcription stopped"],
  wechat_forward_unavailable: ["收不到从微信转发的聊天", "Chats forwarded from WeChat can't be received"],
};

function eventTitle(event: BackgroundEvent, lang: Lang) {
  const { l } = reportWords(lang);
  const known = (event.step && Object.hasOwn(eventTitles, event.step) && eventTitles[event.step]) ||
    (event.code && Object.hasOwn(eventTitles, event.code) && eventTitles[event.code]);
  if (known) return l(...known);
  if (event.location === "settings.agents") return l("更新 AI 工具连接", "Update AI tool connection");
  if (event.location?.startsWith("agent.")) return l("处理 AI 工具请求", "Handle an AI tool request");
  if (/^(devices|relay|projection)\./.test(event.location ?? "")) return l("处理设备连接", "Handle a device connection");
  if (event.location) return l("处理后台请求", "Handle a background request");
  if (["round", "slice", "assign", "digest", "lifecycle", "days"].some(key => event[key] != null)) return l("整理记录", "Summarize records");
  return l("后台事件", "Background event");
}

function eventResult(event: BackgroundEvent, lang: Lang) {
  const { l } = reportWords(lang);
  if (event.ok === true || event.ok === 1) return l("已完成", "Completed");
  if (event.category && /^[a-z_]+(?::[1-5][0-9]{2})?$/.test(event.category)) return modelErrorText(event.category, lang);
  if (event.location || event.ok === false || event.ok === 0) return l("失败", "Failed");
  function hasFailures(fields: Record<string, unknown>): boolean {
    return Number(fields.failed) > 0 || Object.values(fields).some(value =>
      value != null && typeof value === "object" && hasFailures(value as Record<string, unknown>));
  }
  return hasFailures(event) ? l("有步骤未完成", "Some steps didn't complete") : undefined;
}

function BackgroundLog({ lang }: { lang: Lang }) {
  const { l } = reportWords(lang);
  const [source, setSource] = useState<LogSource>("hub");
  return <>
    <LogHeader note={l("展示最近的结构化状态与计数。含原文的诊断行不会显示在这里。",
      "Shows recent statuses and counts. Diagnostic lines containing original text are hidden.")}>
      <Select label={l("来源", "Source")} value={source} change={setSource} options={[
        { value: "hub", label: l("后台服务", "Background service") }, { value: "distill", label: l("内容整理", "Summaries") },
        { value: "collector", label: l("活动采集", "Activity capture") },
      ]} />
    </LogHeader>
    <BackgroundRows key={source} lang={lang} source={source} />
  </>;
}

function BackgroundRows({ lang, source }: { lang: Lang; source: LogSource }) {
  const { l } = reportWords(lang);
  const load = useCallback(async () => {
    const { events } = await hubRequest<{ events: BackgroundEvent[] }>("/v1/runtime/background", { query: { source } });
    return { entries: events.map((event, i) => ({ ...event, id: `${event.at ?? ""}:${i}` })), next: null };
  }, [source]);
  const { page, error, hold } = useLogPage(load, 15_000);
  const [open, setOpen] = useState<string>();
  return <>
    <LogDays lang={lang} entries={page?.entries ?? []} renderDay={rows => rows.map(event =>
      <LogRow key={event.id} title={eventTitle(event, lang)} description={eventResult(event, lang)}
        at={event.at} lang={lang} open={open === event.id} toggle={() => {
          const next = open === event.id ? undefined : event.id;
          setOpen(next);
          hold(Boolean(next));
        }}>
        <pre className="settings-code">{JSON.stringify(event, (key, value) => key === "id" ? undefined : value, 2)}</pre>
      </LogRow>)} />
    <LogFooter lang={lang} error={error} pending={!page && !error}
      empty={!page?.entries.length ? l("暂时没有可展示的运行状态", "No background activity to show yet") : undefined} />
  </>;
}
