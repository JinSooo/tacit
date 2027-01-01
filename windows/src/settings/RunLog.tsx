import { signal, View } from "nsh";
import { hubRequest } from "../api";
import type { Lang } from "../i18n";
import { modelErrorText } from "../modelStatus";
import { LogList, LogRow, missingSnapshot, RunSnapshot, useLogPage, type LogPage } from "../report/LogRows";
import { reportWords } from "../report/words";
import { lang as language, ready, t } from "../session";
import { Choose, Hint, Prose, Row, Segmented, Setting, Stack } from "../ui/Controls";
import { AuditPage } from "./Audit";

type Tab = "models" | "reads" | "background";
type Call = {
  id: string;
  at: string;
  task: string | null;
  model: string | null;
  error: string | null;
  ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  application_state: string;
  provider_state: string;
  validation_state: string;
  content_state: string;
};
const modelPage = async (cursor?: string): Promise<LogPage<Call>> => {
  const page = await hubRequest<{ calls: Call[]; next_cursor: string | null }>("/v1/runtime/models", {
    query: cursor ? { cursor } : {},
  });
  return { entries: page.calls, next: page.next_cursor };
};

const taskTitles: Record<string, [string, string]> = {
  assign: ["整理活动", "Summarize activities"],
  thread_digest: ["整理事项", "Summarize tasks"],
  thread_brief: ["事项摘要", "Task summary"],
  classify: ["判断归属", "Classify activities"],
  dedupe: ["合并事项", "Merge tasks"],
  project: ["项目进展", "Project progress"],
  project_brief: ["项目摘要", "Project summary"],
  day: ["每日时间线", "Daily timeline"],
  day_polish: ["润色时间线", "Polish timeline"],
  day_brief: ["当天概述", "Day overview"],
  conversation_summary: ["对话总结", "Conversation summary"],
  connection_test: ["测试连接", "Test connection"],
  ask: ["问一问", "Ask"],
};

function modelResult(call: Call, lang: Lang) {
  const { l } = reportWords(lang);
  if (call.application_state === "discarded") return l("记录已变化，未采用", "Records changed, result discarded");
  if (call.application_state === "applied") return l("已用于更新", "Applied");
  if (call.error) return l("失败", "Failed");
  if (call.application_state === "unknown")
    return call.validation_state === "passed"
      ? l("调用成功，采用情况未记录", "Call succeeded, application status unavailable")
      : l("调用失败", "Call failed");
  if (call.validation_state === "passed") return l("校验通过，待确认采用", "Validation passed, awaiting application");
  if (call.provider_state === "sending") return l("等待模型返回", "Waiting for the model");
  if (call.provider_state === "returned") return l("已返回，校验未通过", "Response received, validation failed");
  return l("准备发送", "Preparing to send");
}

type BackgroundEvent = {
  at?: string;
  step?: string;
  code?: string;
  category?: string;
  location?: string;
  ok?: boolean | number;
  [key: string]: unknown;
};
const eventTitles: Record<string, [string, string]> = {
  assign: ["判断活动归属", "Group activities"],
  classify: ["判断活动归属", "Group activities"],
  digest: ["整理事项", "Summarize tasks"],
  projects: ["更新项目进展", "Update project progress"],
  day: ["更新时间线", "Update the timeline"],
  day_polish: ["更新时间线", "Update the timeline"],
  today: ["更新时间线", "Update the timeline"],
  conversations: ["总结对话", "Summarize conversations"],
  storage_busy: ["记录库正忙", "Record storage is busy"],
  started: ["开始采集", "Activity capture started"],
  outbox_degraded: ["暂时无法加密保存待发送记录", "Encrypted storage for pending records is temporarily unavailable"],
  outbox_dropped: ["部分待发送记录已丢弃", "Some pending records were discarded"],
  status_write_failed: ["无法保存运行状态", "Couldn't save the runtime status"],
  audio_worker_launch_failed: ["无法启动转写", "Couldn't start transcription"],
  audio_worker_exit: ["转写已停止", "Transcription stopped"],
  wechat_forward_unavailable: ["收不到从微信转发的聊天", "Chats forwarded from WeChat can't be received"],
};

function eventTitle(event: BackgroundEvent, lang: Lang) {
  const { l } = reportWords(lang);
  const known =
    (event.step && Object.hasOwn(eventTitles, event.step) && eventTitles[event.step]) ||
    (event.code && Object.hasOwn(eventTitles, event.code) && eventTitles[event.code]);
  if (known) return l(...known);
  if (event.location === "settings.agents") return l("更新 AI 工具连接", "Update AI tool connection");
  if (event.location?.startsWith("agent.")) return l("处理 AI 工具请求", "Handle an AI tool request");
  if (/^(devices|relay|projection)\./.test(event.location ?? ""))
    return l("处理设备连接", "Handle a device connection");
  if (event.location) return l("处理后台请求", "Handle a background request");
  if (["round", "slice", "assign", "digest", "lifecycle", "days"].some((key) => event[key] != null))
    return l("整理记录", "Summarize records");
  return l("后台事件", "Background event");
}

function eventResult(event: BackgroundEvent, lang: Lang) {
  const { l } = reportWords(lang);
  if (event.ok === true || event.ok === 1) return l("已完成", "Completed");
  if (event.category && /^[a-z_]+(?::[1-5][0-9]{2})?$/.test(event.category))
    return modelErrorText(event.category, lang);
  if (event.location || event.ok === false || event.ok === 0) return l("失败", "Failed");
  function hasFailures(fields: Record<string, unknown>): boolean {
    return (
      Number(fields.failed) > 0 ||
      Object.values(fields).some(
        (value) => value != null && typeof value === "object" && hasFailures(value as Record<string, unknown>),
      )
    );
  }
  return hasFailures(event) ? l("有步骤未完成", "Some steps didn't complete") : undefined;
}

export function RunLogPage() {
  const tab = signal<Tab>("models");
  return (
    <View style={{ flex: 1, gap: 12 }}>
      <Segmented
        value={tab()}
        change={tab.set}
        options={[
          { id: "models-tab", value: "models", label: t("模型整理", "Model summaries") },
          { id: "reads-tab", value: "reads", label: t("AI 工具读取", "AI tool reads") },
          { id: "background-tab", value: "background", label: t("后台运行", "Background activity") },
        ]}
      />
      {!ready() ? (
        <Hint danger>{t("连不上后台服务", "Can't reach the background service")}</Hint>
      ) : tab() === "models" ? (
        <ModelLog />
      ) : tab() === "reads" ? (
        <AuditPage />
      ) : (
        <BackgroundLog />
      )}
    </View>
  );
}

function ModelLog() {
  const log = useLogPage(modelPage, () => "models", 30000),
    expanded = signal("");
  const lang = language(),
    l = t;
  function row(call: Call) {
    const label =
      call.task === null
        ? l("早期调用", "Earlier call")
        : l(...(taskTitles[call.task] ?? ["模型整理", "Summarize with model"]));
    const elapsed =
      call.ms == null
        ? l("进行中", "In progress")
        : call.ms < 1000
          ? Math.trunc(call.ms) + " ms"
          : l(`${(call.ms / 1000).toFixed(1)} 秒`, `${(call.ms / 1000).toFixed(1)} sec`);
    const routine =
      call.application_state === "applied" ||
      (call.application_state === "unknown" && !call.error && call.validation_state === "passed");
    const result = modelResult(call, lang),
      comma = l("，", ", ");

    return (
      <LogRow
        id={call.id}
        title={label}
        at={call.at}
        danger={!!call.error}
        description={[call.model ?? l("模型未记录", "Model unknown"), elapsed, ...(routine ? [] : [result])].join(
          comma,
        )}
        open={expanded() === call.id}
        toggle={() => {
          const open = expanded() !== call.id;
          log.hold(open);
          expanded.set(open ? call.id : "");
        }}
      >
        <ModelDetails call={call} />
      </LogRow>
    );
  }
  return (
    <View style={{ flex: 1, gap: 8 }}>
      <Hint>
        {l(
          "正文在本机保存 7 天。删除任一历史记录时，所有调用正文会一并清空，时间和状态保留。",
          "Call content is saved locally for 7 days. Deleting any record clears all call content and keeps times and statuses.",
        )}
      </Hint>
      <LogList
        id="model-log"
        data={log}
        empty={l("还没有模型调用", "No model calls yet")}
        render={(calls) => row(calls[0]!)}
      />
    </View>
  );
}
function ModelDetails(p: { call: Call }) {
  const lang = language(),
    l = t;
  const quantity = (count?: number | null) =>
    count == null
      ? l("未知", "Unknown")
      : `${count.toLocaleString(lang)} ${lang === "en" && count !== 1 ? "tokens" : "token"}`;
  const provider = () =>
    p.call.provider_state === "returned"
      ? l("已返回", "Received")
      : p.call.provider_state === "sending"
        ? l("等待中", "Waiting")
        : l("失败或未发送", "Failed or unsent");
  const validation = () =>
    p.call.validation_state === "passed"
      ? l("通过", "Passed")
      : p.call.validation_state === "failed"
        ? l("未通过", "Failed")
        : l("未记录", "Not recorded");

  return (
    <Stack>
      <Row wrap>
        <Hint>{l("输入", "Input") + " " + quantity(p.call.input_tokens)}</Hint>
        <Hint>{l("输出", "Output") + " " + quantity(p.call.output_tokens)}</Hint>
        <Hint>{l("模型响应", "Response") + " " + provider()}</Hint>
        <Hint>{l("校验", "Validation") + " " + validation()}</Hint>
      </Row>
      {p.call.error ? <Hint danger>{modelErrorText(p.call.error, lang)}</Hint> : null}
      {p.call.content_state === "not_recorded" ? (
        <Hint>{missingSnapshot(p.call.content_state, lang)}</Hint>
      ) : (
        <RunSnapshot id={p.call.id} />
      )}
    </Stack>
  );
}

function BackgroundLog() {
  const source = signal("hub"),
    expanded = signal(""),
    lang = language(),
    l = t;
  const log = useLogPage(
    async () => {
      const { events } = await hubRequest<{ events: BackgroundEvent[] }>("/v1/runtime/background", {
        query: { source: source() },
      });
      return { entries: events.map((event, i) => ({ ...event, id: `${event.at ?? ""}:${i}` })), next: null };
    },
    source,
    15000,
  );
  return (
    <View style={{ flex: 1, gap: 10 }}>
      <Setting
        title={l("来源", "Source")}
        detail={l(
          "展示最近的结构化状态与计数。含原文的诊断行不会显示在这里。",
          "Shows recent statuses and counts. Diagnostic lines containing original text are hidden.",
        )}
      >
        <Choose
          label={l("来源", "Source")}
          id="log-source"
          value={source()}
          change={(value) => {
            expanded.set("");
            source.set(value);
          }}
          items={[
            { value: "hub", title: l("后台服务", "Background service") },
            { value: "distill", title: l("内容整理", "Summaries") },
            { value: "collector", title: l("活动采集", "Activity capture") },
          ]}
        />
      </Setting>
      <LogList
        id="background-log"
        data={log}
        empty={l("暂时没有可展示的运行状态", "No background activity to show yet")}
        render={(items) => {
          const event = items[0]!;
          return (
            <LogRow
              title={eventTitle(event, lang)}
              id={event.id}
              description={eventResult(event, lang)}
              at={event.at}
              open={expanded() === event.id}
              toggle={() => {
                const next = expanded() === event.id ? "" : event.id;
                expanded.set(next);
                log.hold(!!next);
              }}
            >
              <View selectable>
                <Prose size={13}>{JSON.stringify(event, (key, value) => (key === "id" ? undefined : value), 2)}</Prose>
              </View>
            </LogRow>
          );
        }}
      />
    </View>
  );
}
