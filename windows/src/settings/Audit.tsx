import { useCallback, useEffect, useState } from "react";
import { FileTextIcon, FolderIcon, ListBulletsIcon } from "@phosphor-icons/react";
import { AGENT_TOOLS } from "../../../packages/record/agent-tools";
import { auditTarget, hubRequest } from "../api";
import type { AuditRead } from "../backendTypes";
import type { Lang } from "../i18n";
import { LogDays, LogFooter, LogHeader, LogRow, RunSnapshot, useLogPage } from "../report/LogRows";
import { reportWords } from "../report/words";
import { words } from "../words";
import { Loading } from "../ui/States";
import { SourceBadge, SourceIcon } from "../SourceIcons";
import { useResource } from "../useResource";
import { Message, Select, SettingsError } from "./controls";
import { useSettings } from "./pages";

type Read = AuditRead & { bytes?: number; args: AuditRead["args"] & Record<string, string | number | string[] | undefined> };
type Target = Awaited<ReturnType<typeof auditTarget>>;
type Resolve = (id: string, signal: AbortSignal) => Promise<Target>;

const changes = new Set(["status", "task_status", "project_rename", "summarize", "pause", "resume"]);
const lookup = (read: Read) => !changes.has(read.kind);
function toolLabel(id: string, lang: Lang) {
  const { l } = reportWords(lang);
  if (id === "cli") return l("命令行", "Command line");
  if (id === "mcp") return l("其他 AI 工具", "Other AI tool");
  if (id === "ask") return l("问一问", "Ask");
  return AGENT_TOOLS.find(tool => tool.id === id)?.label ?? id;
}
function ToolMark({ id, lang }: { id: string; lang: Lang }) {
  const tool = AGENT_TOOLS.find(entry => entry.id === id);
  const source = tool?.source ?? (id === "claude-desktop" ? "claude.desktop" : undefined);
  if (source) return <SourceIcon app={{ source, name: tool?.label }} lang={lang} size={28} />;
  return <SourceBadge glyph={id === "ask" ? "magnifying-glass" : id === "cli" ? "terminal-window"
    : tool ? tool.symbol ?? "terminal-window" : "circle-dashed"} />;
}

const failed = (read: Read) => read.ok === false || read.ok === 0;

function groups(reads: Read[]) {
  const result: Read[][] = [];
  const key = (read: Read) => JSON.stringify([read.tool, read.kind, failed(read),
    Object.entries(read.args).sort(([a], [b]) => a.localeCompare(b)), lookup(read) ? null : read.result_ids]);
  for (const read of reads) {
    const previous = result.at(-1);
    if (previous?.[0] && key(previous[0]) === key(read)) previous.push(read);
    else result.push([read]);
  }
  return result;
}

// Hub target resolution probes tasks, projects and records. Share the budget across all expanded rows.
function targetQueue(): Resolve {
  let active = 0;
  const pending: (() => void)[] = [];
  return async (id, signal) => {
    if (active >= 6) await new Promise<void>(resolve => pending.push(resolve));
    active++;
    try {
      signal.throwIfAborted();
      return await auditTarget(id, signal);
    } finally {
      active--;
      pending.shift()?.();
    }
  };
}

export function AuditPage() {
  const { lang, ready } = useSettings();
  const { l } = reportWords(lang);
  const [tool, setTool] = useState("");
  const [tools, setTools] = useState<string[]>([]);
  const observe = useCallback((seen: string[]) => {
    setTools(previous => {
      const next = [...new Set([...previous, ...seen])];
      return next.length === previous.length ? previous : next;
    });
  }, []);
  return !ready ? <Message attention>{l("连不上后台服务", "Can't reach the background service")}</Message> : <>
    <LogHeader note={l("内容链接查看的是当前记录；项目进展可查看当时给出的正文。",
      "Record links show current content. Project progress shows what was returned at the time.")}>
      {tools.length > 1 && <Select label={l("工具", "Tool")} value={tool} change={setTool}
        options={[{ value: "", label: l("全部", "All") }, ...tools.map(value => ({ value, label: toolLabel(value, lang) })).sort((a, b) => a.label.localeCompare(b.label, lang))]} />}
    </LogHeader>
    <AuditRows key={tool} tool={tool} lang={lang} observe={observe} />
  </>;
}

function AuditRows({ tool, lang, observe }: { tool: string; lang: Lang; observe: (tools: string[]) => void }) {
  const { l } = reportWords(lang);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [resolve] = useState(targetQueue);
  const load = useCallback(async (cursor?: string) => {
    const { reads, next_cursor } = await hubRequest<{ reads: Read[]; next_cursor: string | null }>("/v1/audit", {
      query: { ...(tool ? { tool } : {}), ...(cursor ? { cursor } : {}) },
    });
    return { entries: reads, next: next_cursor };
  }, [tool]);
  const { page, error, more, busy, retry } = useLogPage(load);
  useEffect(() => {
    if (!tool && page) observe(page.entries.map(read => read.tool));
  }, [tool, page, observe]);
  function toggle(id: string) {
    setExpanded(previous => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }
  return <>
    <LogDays lang={lang} entries={page?.entries ?? []} renderDay={rows => groups(rows).map(([first, ...repeated]) => {
      if (!first) return null;
      if (!repeated.length) return <AuditRow key={first.id} read={first} lang={lang} resolve={resolve}
        expanded={expanded.has(first.id)} toggle={() => toggle(first.id)} />;
      const id = "group:" + first.id, count = repeated.length + 1;
      return <AuditRow key={id} read={first} lang={lang} resolve={resolve} count={count} expanded={expanded.has(id)} toggle={() => toggle(id)}>
        {[first, ...repeated].map(read => <AuditRow key={read.id} read={read} lang={lang} resolve={resolve} nested
          expanded={expanded.has(read.id)} toggle={() => toggle(read.id)} />)}
      </AuditRow>;
    })} />
    <LogFooter lang={lang} pending={!page && !error} error={error} next={page?.next} busy={busy} more={more} retry={retry} auto fallback={words(lang).serviceUnavailable}
      empty={!page?.entries.length ? l("AI 工具还没有读取过", "AI tools haven't read anything yet") : undefined} />
  </>;
}

function action(read: Read, lang: Lang) {
  const { l } = reportWords(lang), { args } = read;
  switch (read.kind) {
    case "context": return args.event === "compact" ? l("旧版在对话压缩后重新提供记录", "Earlier versions restored context after compaction")
      : args.event ? l("旧版在新会话开始时提供记录", "Earlier versions provided context at session start") : l("查看项目进展", "View project progress");
    case "now": return l("查看此刻", "View now");
    case "get":
      switch (args.level ?? "brief") {
        case "brief": return l("读取简介", "Read brief");
        case "detail": return l("读取详情", "Read details");
        case "evidence": return l("读取依据", "Read supporting records");
        default: return l("读取内容", "Read content");
      }
    case "search": return l("搜索历史记录", "Search records");
    case "timeline": return l("查看时间线", "View timeline");
    case "tasks": return l("查看未完成事项", "View unfinished tasks");
    case "append": return l("添加到历史记录", "Add to records");
    case "status": return l("查看 Tacit 状态", "Check Tacit status");
    case "project_rename": return l("项目改名", "Rename a project");
    case "summarize": return l("整理今天", "Summarize today");
    case "pause": return l("请求暂停记录", "Ask to pause recording");
    case "resume": return l("请求恢复记录", "Ask to resume recording");
    case "task_status":
      switch (args.after) {
        case "done": return l("完成事项", "Finish a task");
        case "active": return l("重开事项", "Reopen a task");
        case "abandoned": return l("放弃事项", "Abandon a task");
        default: return l("改事项状态", "Change a task");
      }
    default: return read.kind;
  }
}

function changeNote(read: Read, lang: Lang) {
  const { l } = reportWords(lang), { args } = read;
  if (args.before_name != null && args.after_name != null) return `${args.before_name} → ${args.after_name}`;
  if (args.until === "tomorrow") return l("到明天", "Until tomorrow");
  if (args.until === "hour") return l("1 小时", "One hour");
  switch (args.result) {
    case "unchanged": return l("本来就是这样", "Already that way");
    case "already_requested": return l("刚请求过，没有重复整理", "Already requested");
    case "private": return l("含私密记录，没让它改", "Contains private records, refused");
    case "not_found": return l("没有这一项", "No such item");
    case "limited": return l("短时间改得太多，已拦下", "Too many changes at once, refused");
  }
}

function AuditRow({ read, lang, resolve, count = 1, nested, expanded, toggle, children }: {
  read: Read; lang: Lang; resolve: Resolve; count?: number; nested?: boolean; expanded: boolean; toggle: () => void; children?: React.ReactNode;
}) {
  const { l } = reportWords(lang);
  const ids = [...new Set(read.result_ids)].sort();
  const targetId = String(lookup(read) ? read.args.id ?? "" : read.args.before_name == null ? read.result_ids[0] ?? "" : "");
  const resolveTitle = useCallback((signal: AbortSignal) => resolve(targetId, signal), [resolve, targetId]);
  const { data: target } = useResource(targetId, resolveTitle, 0, Boolean(targetId) && !/^\d{4}-\d{2}-\d{2}$/.test(targetId));
  const { q_length: length, record_result_count: original, redactions, from, to, result, cwd } = read.args;
  const appendResult: Record<string, string> = {
    created: l("新添加一条", "Added a record"), unchanged: l("已经有了，没有重复添加", "Already saved"),
    corrected: l("内容变了，记成一条修正", "Saved changed content as a correction"), deleted: l("以前删过，没有添加", "Previously deleted"),
  };
  const summary = lookup(read) ? [
    target?.title ?? targetId,
    length && l(`搜了 ${length} 个字`, `Searched for ${length} ${Number(length) === 1 ? "character" : "characters"}`),
    typeof original === "number" && l(`本页命中 ${original} 条原文`, `${original} original ${original === 1 ? "record" : "records"} on this page`),
    typeof result === "string" && Object.hasOwn(appendResult, result) && appendResult[result],
    redactions && l(`隐去了 ${redactions} 处密钥`, `Hidden ${redactions} ${Number(redactions) === 1 ? "secret" : "secrets"}`),
    from ?? to,
  ].filter(Boolean).join(l("，", ", ")) : [target?.title, changeNote(read, lang)].filter(Boolean).join(l("，", ", "));
  return <LogRow title={<>{action(read, lang)} {failed(read) && <span className="attention row-sub">{l("失败", "Failed")}</span>}</>}
    icon={!nested && <span className="audit-tool" title={toolLabel(read.tool, lang)}><ToolMark id={read.tool} lang={lang} />
      <span className="visually-hidden">{toolLabel(read.tool, lang)}</span></span>}
    description={(cwd || summary) && <>{cwd && <code>{cwd}</code>}{cwd && summary && " "}{summary}</>}
    count={count > 1 ? <span title={l(`连续 ${count} 次相同的读取，点开逐次查看`, `${count.toLocaleString("en")} consecutive identical reads. Expand to view each one.`)}>
      {l(`重复 ${count} 次`, `Repeated ${count} times`)}
    </span> : lookup(read) && ids.length > 0 && <span title={read.kind === "context" ? l("给出了几个项目和事项", "Number of projects and tasks returned")
      : l("读到了几个项目、事项、事实或记录", "Number of projects, tasks, facts or records read")}>
      {l(`读到 ${ids.length} 项`, `Read ${ids.length} ${ids.length === 1 ? "item" : "items"}`)}
    </span>}
    at={read.at} lang={lang} open={expanded} toggle={toggle}>
    {children ?? <>
      {!ids.length && lookup(read) && <p className="muted">{l("这次没有读到内容", "Nothing was returned")}</p>}
      {ids.map(id => <AuditLink key={id} id={id} resolve={resolve} lang={lang} />)}
      {read.kind === "context" && <SavedContext id={read.id} lang={lang} />}
      {read.bytes != null && <p className="row-sub">{l(`共返回 ${formatBytes(read.bytes, lang)}`, `${formatBytes(read.bytes, lang)} returned`)}</p>}
    </>}
  </LogRow>;
}

function formatBytes(bytes: number, lang: Lang) {
  return bytes < 1000 ? bytes.toLocaleString(lang) + " B" :
    (bytes / (bytes < 1_000_000 ? 1000 : 1_000_000)).toLocaleString(lang, { maximumFractionDigits: 1 }) + (bytes < 1_000_000 ? " KB" : " MB");
}

function AuditLink({ id, resolve, lang }: { id: string; resolve: Resolve; lang: Lang }) {
  const { openAuditTarget } = useSettings();
  const { l } = reportWords(lang);
  const load = useCallback((signal: AbortSignal) => resolve(id, signal), [resolve, id]);
  const { data, error } = useResource(id, load);
  const [failedOpen, setFailedOpen] = useState(false);
  if (error) return <SettingsError lang={lang} />;
  if (data === undefined) return <Loading lang={lang} />;
  if (!data || failedOpen) return <p className="muted" title={id}>{l("这一项已经删除", "This item was deleted")}</p>;
  const Icon = data.kind === "project" ? FolderIcon : data.kind === "task" ? ListBulletsIcon : FileTextIcon;
  const kind = data.kind === "project" ? l("项目", "Project") : data.kind === "task" ? l("事项", "Task") : l("记录", "Record");
  return <button type="button" className="quiet settings-target" onClick={() => void openAuditTarget(data.kind, data.id).catch(() => setFailedOpen(true))}>
    <span title={kind} aria-hidden="true"><Icon size={14} /></span>{data.title}
  </button>;
}

function SavedContext({ id, lang }: { id: string; lang: Lang }) {
  const [open, setOpen] = useState(false);
  const { l } = reportWords(lang);
  return <>
    <button type="button" className="link settings-target" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? l("收起当时的内容", "Hide saved content") : l("查看当时的内容", "Show saved content")}
    </button>
    {open && <RunSnapshot id={id} lang={lang} />}
  </>;
}
