import { useCallback, useState } from "react";
import { AGENT_SESSIONS } from "../../../packages/record/agent-tools";
import { api } from "../api";
import type { StatusSnapshot } from "../backendTypes";
import type { Lang } from "../i18n";
import { ServiceIcon } from "../ui/ServiceIcon";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { dateTime, Row, Section, Switch, type Run } from "./controls";
import { useSettings } from "./pages";
import type { SessionScan, SessionState, SourceHealth } from "./SourceTypes";

export function useSourceHealth(snapshot: StatusSnapshot | undefined) {
  const { ready } = useSettings();
  const device = snapshot?.sourceDevice;
  const load = useCallback(() => api.sourceHealth(device!), [device]);
  const health = useResource(`source-health:${device}`, load, 5_000, ready && Boolean(device));
  return health.error ? undefined : health.data;
}

export function useSessionTools(snapshot: StatusSnapshot | undefined) {
  const [revision, refresh] = useState(0);
  const state = useResource("session-tools", api.sessionTools, 5_000, Boolean(snapshot), revision);
  return { sessions: state.error ? undefined : state.data, refresh: () => refresh(n => n + 1) };
}

function duration(minutes: number, lang: Lang) {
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
  const { lang } = useSettings();
  const { l } = settingsWords(lang);
  const health = useSourceHealth(snapshot);
  const { sessions, refresh } = useSessionTools(snapshot);
  const recording = snapshot.settings.agentSessions && !snapshot.paused;
  return <Section>
    {AGENT_SESSIONS.map(tool => {
      const state = sessions?.tools.find(row => row.source === tool.source);
      const scan = state?.scan;
      const issue = health?.issues.find(issue => issue.kind === "quiet_source" && issue.source === tool.source);
      const quiet = issue?.kind === "quiet_source" ? duration(issue.foreground_minutes, lang) : undefined;
      const last = dateTime(health?.session_last_received?.[tool.source], lang);
      const warning = !recording || !state?.enabled ? undefined
        : scan === "no_transcript" ? l("本机没有可读取的对话正文", "No readable local transcript")
        : scan === "unrecognized" ? l("无法识别最近的会话格式，请检查 Tacit 更新", "Recent session format not recognized. Check for Tacit updates.")
        : scan === "unavailable" ? l("暂时无法读取会话，稍后点“运行”重试", "Sessions temporarily unavailable. Choose Run to retry.")
        : quiet && scan !== "waiting" ? l(`近 24 小时内，使用约 ${quiet} 未记到对话`, `No chats recorded during ${quiet} of use in the past 24 hours`)
        : undefined;
      const status = last ? l(`最近记录 ${last}`, `Last recorded ${last}`)
        : state?.enabled === false ? l("已关闭", "Off")
        : !scan && !quiet && !state?.installed ? undefined
        : !recording ? l("已暂停记录", "Recording paused")
        : !sessions?.scanned ? l("尚未扫描", "Not scanned yet")
        : !scan ? l("未找到本机会话", "No local sessions found")
        : scan === "waiting" ? l("等待保存", "Pending")
        : readFailure(scan) ? l("尚无记录", "Nothing recorded")
        : health?.session_last_received ? l("已找到会话，尚无记录", "Sessions found, none recorded yet") : l("已找到本机会话", "Local sessions found");
      const note = warning ?? (recording && state?.enabled && scan === "waiting" && last ? l("有新对话等待保存", "New messages pending")
        : tool.id === "trae" ? l("无法记录加密会话", "Encrypted chats are unavailable")
        : tool.id === "doubaowork" ? l("仅记录本机缓存中的对话正文", "Only locally cached messages are available") : undefined);
      return <Row key={tool.id} icon={<ServiceIcon id={tool.id} size={24} />} title={tool.label} detail={<>
        {tool.id === "t3-code" && <span className="session-note">{l("Claude Code 和 Codex 由各自的开关控制", "Claude Code and Codex use their own switches")}</span>}
        {note && <span className={warning ? "session-note attention" : "session-note"}>{note}</span>}
      </>}>
        {status && <span className="session-status">{status}</span>}
        <Switch label={tool.label} checked={state?.enabled ?? true} disabled={busy || !state}
          change={() => void run(async () => { await api.setSessionTool(tool.source, !state?.enabled); refresh(); })} />
      </Row>;
    })}
  </Section>;
}
