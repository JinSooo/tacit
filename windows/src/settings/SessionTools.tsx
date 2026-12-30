import { useCallback, useRef, useState } from "react";
import { MagnifyingGlassIcon, XCircleIcon } from "@phosphor-icons/react";
import { AGENT_SESSIONS } from "../../../packages/record/agent-tools";
import guides from "../../../packages/record/session-guides.json";
import { api } from "../api";
import type { StatusSnapshot } from "../backendTypes";
import type { Lang } from "../i18n";
import { ServiceIcon } from "../ui/ServiceIcon";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { dateTime, LinkRow, Message, Section, Switch, type Run } from "./controls";
import { useSettings } from "./pages";
import type { SessionScan, SessionState, SourceHealth } from "./SourceTypes";

export type SessionTool = typeof AGENT_SESSIONS[number];
export const sessionGuides: Record<string, { zh: string; en: string; keywords: string }> = guides;
export function findSessionTools(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return AGENT_SESSIONS.filter(({ label, id }) => {
    const terms = [label, id, sessionGuides[id]?.keywords].join(" ").toLowerCase();
    return words.every(word => terms.includes(word));
  });
}

export function SourceFinder({ query, change, label, openMatch }: {
  query: string; change: (value: string) => void; label: string; openMatch: () => void;
}) {
  const { lang } = useSettings();
  const input = useRef<HTMLInputElement>(null);
  return <div className="ai-search source-finder">
    <MagnifyingGlassIcon size={16} aria-hidden />
    <input type="text" aria-label={label} placeholder={label} ref={input} value={query} autoComplete="off"
      onInput={event => change(event.currentTarget.value)} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter" && query.trim() && !event.repeat) {
          event.preventDefault(); openMatch();
        } else if (event.key === "Escape" && query) {
          event.stopPropagation(); event.preventDefault(); change("");
        }
      }} />
    {query && <button type="button" className="icon-button" aria-label={settingsWords(lang).l("清除查找内容", "Clear search")}
      onClick={() => { change(""); input.current?.focus(); }}><XCircleIcon size={16} aria-hidden /></button>}
  </div>;
}

export function useSourceHealth(snapshot: StatusSnapshot | undefined) {
  const { ready, generation, sessionImport } = useSettings();
  const device = snapshot?.sourceDevice;
  const load = useCallback(() => api.sourceHealth(device!), [device]);
  const health = useResource(`source-health:${generation}:${device}`, load, 5_000, ready && Boolean(device), sessionImport?.finished);
  return health.error ? undefined : health.data;
}

export function useSessionTools(snapshot: StatusSnapshot | undefined) {
  const { generation, sessionImport } = useSettings();
  const [revision, refresh] = useState(0);
  const state = useResource(`session-tools:${generation}`, api.sessionTools, 5_000, Boolean(snapshot), revision + (sessionImport?.finished ?? 0));
  return { sessions: state.error ? undefined : state.data, error: state.error, refresh: () => refresh(n => n + 1) };
}

export function toolWasScanned(sessions: SessionState | undefined, tool: SessionState["tools"][number] | undefined) {
  return tool?.scanned ?? Boolean(tool?.scan || sessions?.scanned);
}

export function duration(minutes: number, lang: Lang) {
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  if (lang === "zh") return [hours && `${hours} 小时`, rest && `${rest} 分钟`].filter(Boolean).join(" ");
  return [hours && `${hours} hr`, rest && `${rest} min`].filter(Boolean).join(" ");
}

function readFailure(scan: SessionScan | null | undefined) {
  return scan === "no_transcript" || scan === "unavailable" || scan === "unrecognized";
}

export function sessionOverview(sessions: SessionState | undefined, health: SourceHealth | undefined, lang: Lang) {
  const { l } = settingsWords(lang);
  const failed = AGENT_SESSIONS.filter(tool => sessions?.tools.some(state => state.source === tool.source && state.enabled && readFailure(state.scan)));
  if (failed.length) {
    const names = failed.map(tool => tool.label).join(l("、", ", "));
    return l(`${names} 有会话未能读取`, `Some sessions couldn't be read for ${names}`);
  }
  const quiet = health?.issues.flatMap(issue => {
    if (issue.kind !== "quiet_source") return [];
    const state = sessions?.tools.find(tool => tool.source === issue.source);
    if (state?.enabled === false || state?.scan === "waiting") return [];
    const time = duration(issue.foreground_minutes, lang);
    return [l(`${issue.tool}（约 ${time}）`, `${issue.tool} (about ${time} of use)`)];
  }) ?? [];
  return quiet.length ? l(`过去 24 小时，这台电脑使用 ${quiet.join("、")} 时没记到对话`,
    `Some sessions on this computer may be missing from the past 24 hours for ${quiet.join(", ")}.`) : undefined;
}

export function SessionTools({ snapshot, busy, run }: { snapshot: StatusSnapshot; busy: boolean; run: Run }) {
  const { lang, open } = useSettings();
  const { l } = settingsWords(lang);
  const health = useSourceHealth(snapshot);
  const { sessions, refresh, error } = useSessionTools(snapshot);
  const [text, setText] = useState("");
  const tools = findSessionTools(text);
  return <Section>
    <SourceFinder query={text} change={setText} label={l("查找 AI 工具", "Find an AI tool")}
      openMatch={() => { if (tools.length === 1) open({ page: "source", id: tools[0].source }); }} />
    {Boolean(error) && <Message attention>{l("暂时无法读取工具开关", "Tool settings are unavailable")}</Message>}
    {!tools.length && <Message>{l("没有匹配的工具", "No matching tools")}</Message>}
    <SessionToolRows {...{ snapshot, busy, run, sessions, refresh, health, tools }} />
  </Section>;
}

export function SessionToolRows({ snapshot, busy, run, sessions, refresh, health, tools, explainScope }: {
  snapshot: StatusSnapshot; busy: boolean; run: Run; sessions?: SessionState; refresh: () => void;
  health?: SourceHealth; tools: SessionTool[]; explainScope?: boolean;
}) {
  const { lang, open } = useSettings();
  const { l } = settingsWords(lang);
  const recording = snapshot.settings.agentSessions && !snapshot.paused;
  return <>
    {tools.map(tool => {
      const state = sessions?.tools.find(row => row.source === tool.source);
      const scan = state?.scan;
      const issue = health?.issues.find(issue => issue.kind === "quiet_source" && issue.source === tool.source);
      const quiet = issue?.kind === "quiet_source" ? duration(issue.foreground_minutes, lang) : undefined;
      const last = dateTime(health?.session_last_received?.[tool.source], lang);
      const warning = !recording || !state?.enabled ? undefined
        : scan === "no_transcript" ? l("本机没有可读取的对话正文", "No readable local transcript")
        : scan === "unrecognized" ? l("无法识别最近的会话格式，请检查 Tacit 更新", "Recent session format not recognized. Check for Tacit updates.")
        : scan === "unavailable" ? l("暂时无法读取会话", "Sessions are temporarily unavailable.")
        : quiet && scan !== "waiting" ? l(`近 24 小时内，使用约 ${quiet} 未记到对话`, `No chats recorded during ${quiet} of use in the past 24 hours`)
        : undefined;
      const status = last ? l(`最近入库 ${last}`, `Last saved ${last}`)
        : state?.enabled === false ? l("已关闭", "Off")
        : !scan && !quiet && !state?.installed && !explainScope ? undefined
        : !recording ? l("已暂停记录", "Recording paused")
        : !toolWasScanned(sessions, state) ? l("尚未扫描", "Not scanned yet")
        : !scan ? l("未找到本机会话", "No local sessions found")
        : scan === "waiting" ? l("等待保存", "Pending")
        : readFailure(scan) ? undefined
        : health?.session_last_received ? l("已找到会话，尚无记录", "Sessions found, none recorded yet") : l("已找到本机会话", "Local sessions found");
      const scope = explainScope ? sessionGuides[tool.id]?.[lang] : tool.id === "t3-code"
        ? l("Claude Code 和 Codex 由各自的开关控制", "Claude Code and Codex use their own switches") : undefined;
      const note = warning ?? (recording && state?.enabled && scan === "waiting" && last ? l("有新对话等待保存", "New messages pending")
        : !scope && tool.id === "trae" ? l("无法记录加密会话", "Encrypted chats are unavailable")
        : !scope && tool.id === "doubaowork" ? l("仅记录本机缓存中的对话正文", "Only locally cached messages are available") : undefined);
      return <LinkRow key={tool.id} icon={<ServiceIcon id={tool.id} size={24} />} title={tool.label}
        label={[tool.label, note, status, l("查看详情", "View details")].filter(Boolean).join(l("，", ", ")) + (scope ? " " + scope : "")}
        open={() => open({ page: "source", id: tool.source })} value={status && <span className="session-status">{status}</span>}
        detail={(note || scope) && <>
          {scope && <span className="session-note">{scope}</span>}
          {note && <span className={warning ? "session-note attention" : "session-note"}>{note}</span>}
        </>}>
        {state && <Switch label={tool.label} checked={state.enabled} disabled={busy}
          change={() => void run(async () => { await api.setSessionTool(tool.source, !state.enabled); refresh(); })} />}
      </LinkRow>;
    })}
  </>;
}
