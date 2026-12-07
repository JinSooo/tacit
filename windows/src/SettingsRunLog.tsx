import { useCallback, useState } from "react";
import { CaretRight } from "@phosphor-icons/react";
import { AGENT_TOOLS } from "../../packages/record/agent-tools";
import { auditTarget, hubRequest } from "./api";
import { DelayedMessage } from "./DelayedMessage";
import type { Lang } from "./i18n";
import { dateTime, Row, Section, SettingsError } from "./SettingsControls";
import { modelErrorText } from "./modelStatus";
import type { OpenAuditTarget } from "./settingsTypes";
import { settingsWords } from "./words";
import { useResource } from "./useResource";

type Tab = "models" | "reads" | "background";
type Call = {
  id: string; at: string; task: string | null; model: string | null; error: string | null;
  ms: number | null; input_tokens: number | null; output_tokens: number | null;
  application_state: string;
};
type Read = {
  id: string; at: string; tool: string; kind: string; args: { q?: string; snapshot_state?: string; record_result_count?: number; approximate_result_ids?: string[] };
  result_ids: string[];
};
type Page<T> = { entries: T[]; next_cursor: string | null };
const modelPage = async (cursor?: string): Promise<Page<Call>> => {
  const page = await hubRequest<{ calls: Call[]; next_cursor: string | null }>("/v1/runtime/models", { query: cursor ? { cursor } : {} });
  return { entries: page.calls, next_cursor: page.next_cursor };
};
const readPage = async (cursor?: string): Promise<Page<Read>> => {
  const page = await hubRequest<{ reads: Read[]; next_cursor: string | null }>("/v1/audit", { query: cursor ? { cursor } : {} });
  return { entries: page.reads, next_cursor: page.next_cursor };
};

export function SettingsRunLog({ lang, ready, back, openAuditTarget }: {
  lang: Lang; ready: boolean; back: () => void; openAuditTarget: OpenAuditTarget;
}) {
  const t = settingsWords(lang);
  const [tab, setTab] = useState<Tab>("models");
  const labels = { models: t.l("模型整理", "Model summaries"), reads: t.l("AI 工具读取", "AI tool reads"), background: t.l("后台运行", "Background activity") };
  return <>
    <button type="button" className="text-button neutral settings-log-back" onClick={back}>{t.l("返回维护", "Back to maintenance")}</button>
    <section aria-label={t.runLog}>
      <h2>{t.runLog}</h2>
      <nav className="settings-nav" aria-label={t.runLog}>
        {(Object.keys(labels) as Tab[]).map(item => <button type="button" key={item} aria-pressed={tab === item} onClick={() => setTab(item)}>{labels[item]}</button>)}
      </nav>
      {!ready ? <p className="attention">{t.unavailable}</p>
        : tab === "background" ? <BackgroundLog lang={lang} />
        : tab === "models" ? <Logs key="models" lang={lang} load={modelPage} row={(entry, open) => <ModelLog lang={lang} call={entry} open={open} />} />
        : <Logs key="reads" lang={lang} load={readPage} row={(entry, open) => <ReadLog lang={lang} read={entry} open={open} openAuditTarget={openAuditTarget} />} />}
    </section>
  </>;
}

function Logs<T extends { id: string }>({ lang, load, row }: {
  lang: Lang; load: (cursor?: string) => Promise<Page<T>>; row: (entry: T, open: boolean) => React.ReactNode;
}) {
  const t = settingsWords(lang);
  const [older, setOlder] = useState<Page<T>>();
  const [expanded, setExpanded] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const fetchPage = useCallback(() => load(), [load]);
  const { data, error } = useResource("log", fetchPage, older || expanded ? 0 : 30_000);
  const page = older ?? data;
  if (!page) return error ? <SettingsError lang={lang} /> : <DelayedMessage text={t.loading} />;
  if (!page.entries.length) return <p className="muted">{t.l("还没有运行记录", "No entries yet")}</p>;
  return <>
    <Section>{page.entries.map(entry => {
      const open = expanded === entry.id;
      return <div className="settings-log-entry" key={entry.id}>
        <button type="button" aria-expanded={open} className="settings-log-summary"
          onClick={() => setExpanded(open ? undefined : entry.id)}>
          <CaretRight size={12} aria-hidden="true" />{row(entry, false)}
        </button>
        {open && <div className="settings-log-detail">{row(entry, true)}</div>}
      </div>;
    })}</Section>
    {failed && <SettingsError lang={lang} />}
    {page.next_cursor && <div className="footer"><button type="button" className="text-button" disabled={busy} onClick={async () => {
      setBusy(true);
      setFailed(false);
      try {
        const next = await load(page.next_cursor ?? undefined);
        setOlder({ entries: [...page.entries, ...next.entries.filter(entry => !page.entries.some(item => item.id === entry.id))], next_cursor: next.next_cursor });
      } catch { setFailed(true); }
      finally { setBusy(false); }
    }}>{busy ? t.working : t.more}</button></div>}
  </>;
}

function ModelLog({ lang, call, open }: { lang: Lang; call: Call; open: boolean }) {
  const t = settingsWords(lang);
  const labels: Record<string, string> = {
    assign: t.l("整理事项", "Organize tasks"), digest: t.l("整理事项经过", "Summarize task history"),
    brief: t.l("更新项目进展", "Update project progress"), day: t.l("整理时间线", "Summarize timeline"),
    day_polish: t.l("润色时间线", "Polish timeline"), day_brief: t.l("写当天概述", "Write day overview"),
    connection_test: t.l("测试连接", "Test connection"), conversation: t.l("整理对话", "Summarize conversation"),
  };
  if (!open) return <>
    <span>{labels[call.task ?? ""] ?? t.l("模型整理", "Model summary")}</span>
    <span className="row-sub">{call.model}</span>
    <span className="row-sub">{dateTime(call.at, lang)}</span>
  </>;
  return <>
    {call.error && <p className="attention">{modelErrorText(call.error, lang)}</p>}
    <dl className="settings-status">
      {call.ms != null && <><dt>{t.l("耗时", "Duration")}</dt><dd>{(call.ms / 1_000).toLocaleString(lang, { maximumFractionDigits: 2 })} {t.l("秒", "sec")}</dd></>}
      {call.input_tokens != null && <><dt>{t.l("输入", "Input")}</dt><dd>{call.input_tokens.toLocaleString(lang)} tokens</dd></>}
      {call.output_tokens != null && <><dt>{t.l("输出", "Output")}</dt><dd>{call.output_tokens.toLocaleString(lang)} tokens</dd></>}
      {call.application_state === "applied" && <><dt>{t.l("结果", "Result")}</dt><dd>{t.l("已采用", "Applied")}</dd></>}
    </dl>
    <RunSnapshot id={call.id} lang={lang} />
  </>;
}

function ReadLog({ lang, read, open, openAuditTarget }: {
  lang: Lang; read: Read; open: boolean; openAuditTarget: OpenAuditTarget;
}) {
  const t = settingsWords(lang);
  const labels: Record<string, string> = {
    context: t.l("查看项目进展", "Read project progress"), project: t.l("查看项目进展", "Read project progress"),
    now: t.l("查看此刻", "Read Now"), get: t.l("查看详情", "Read details"),
    search: t.l("搜索记录", "Search records"), timeline: t.l("查看时间线", "Read timeline"), append: t.l("补写记录", "Add a record"),
  };
  if (!open) return <>
    <span>{labels[read.kind] ?? t.l("读取", "Read")}</span>
    <span className="row-sub">{AGENT_TOOLS.find(tool => tool.id === read.tool)?.label ?? read.tool}</span>
    <span className="row-sub">{dateTime(read.at, lang)}</span>
  </>;
  const ids = [...new Set(read.result_ids)];
  const approximate = read.args.approximate_result_ids?.length ?? 0;
  return <>
    {read.args.q && <p>{t.l("搜索词", "Search terms")} <strong>{read.args.q}</strong></p>}
    <p className="row-sub">{read.kind === "search" && read.args.record_result_count !== undefined
      ? t.l(`本页返回 ${read.result_ids.length} 条结果，其中 ${read.args.record_result_count} 条原文` + (approximate ? `、${approximate} 条相近的原文` : ""),
        `${read.result_ids.length} results on this page, including ${read.args.record_result_count} original records` + (approximate ? ` and ${approximate} close matches` : ""))
      : t.l(`返回 ${ids.length} 条结果`, `${ids.length} ${ids.length === 1 ? "result" : "results"} returned`)}</p>
    {ids.map(id => <AuditTargetLink key={id} id={id} lang={lang} open={openAuditTarget} />)}
    {read.kind === "context" && <details>
      <summary>{t.l("保存的项目进展", "Saved project progress")}</summary><RunSnapshot id={read.id} lang={lang} />
    </details>}
  </>;
}

function AuditTargetLink({ id, lang, open }: { id: string; lang: Lang; open: OpenAuditTarget }) {
  const t = settingsWords(lang);
  const load = useCallback((signal: AbortSignal) => auditTarget(id, signal), [id]);
  const { data, error } = useResource(id, load);
  const [failed, setFailed] = useState(false);
  if (error || failed) return <SettingsError lang={lang} />;
  if (data === undefined) return <DelayedMessage text={t.loading} />;
  if (!data) return <span className="row-sub">{t.l("这条内容已删除或无法打开", "This item is no longer available")}</span>;
  return <button type="button" className="text-button settings-target"
    onClick={() => void open(data.kind, data.id).catch(() => setFailed(true))}>{data.title}</button>;
}

function BackgroundLog({ lang }: { lang: Lang }) {
  const t = settingsWords(lang);
  const [source, setSource] = useState("hub");
  const load = useCallback(() => hubRequest<{ events: Record<string, unknown>[] }>("/v1/runtime/background", { query: { source } }), [source]);
  const { data, error } = useResource(source, load, 15_000);
  return <>
    <Section><Row title={t.l("来源", "Source")}>
      <select aria-label={t.l("来源", "Source")} value={source} onChange={event => setSource(event.target.value)}>
        <option value="hub">{t.background}</option><option value="distill">{t.l("整理", "Summaries")}</option>
        <option value="collector">{t.l("采集", "Capture")}</option>
      </select>
    </Row></Section>
    {error ? <SettingsError lang={lang} /> : !data ? <DelayedMessage text={t.loading} /> : !data.events.length
      ? <p className="muted">{t.l("还没有运行记录", "No entries yet")}</p>
      : <Section>{[...data.events].reverse().map((event, i) => <pre key={i} className="settings-code">{JSON.stringify(event, null, 2)}</pre>)}</Section>}
  </>;
}

function RunSnapshot({ id, lang }: { id: string; lang: Lang }) {
  const t = settingsWords(lang);
  const load = useCallback(() => hubRequest<{ content_state: string; transport: string; kind: string; request: unknown; response: string | null } | null>(
    "/v1/runtime/calls/" + encodeURIComponent(id), { missing: null }), [id]);
  const { data, error } = useResource(id, load, 5_000);
  if (error) return <SettingsError lang={lang} />;
  if (data === undefined) return <DelayedMessage text={t.loading} />;
  if (data?.content_state !== "available") return <p className="row-sub">{t.l("正文已过期、被清除或当时未保存。", "The content expired, was cleared, or was never saved.")}</p>;
  return <>
    {data.transport === "cli" && <p className="row-sub">{t.l("这里显示交给命令行工具的内容。", "This shows the input sent to the command-line tool.")}</p>}
    {data.request != null && <details open><summary>{t.l("请求", "Request")}</summary><pre className="settings-code">{data.kind === "context" && typeof data.request === "object" && "text" in data.request
      ? String(data.request.text) : JSON.stringify(data.request, null, 2)}</pre></details>}
    {data.response && <details><summary>{t.l("回复", "Response")}</summary><pre className="settings-code">{data.response}</pre></details>}
  </>;
}
