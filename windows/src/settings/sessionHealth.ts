import { AGENT_SESSIONS } from "../../../packages/record/agent-tools";
import guides from "../../../packages/record/session-guides.json";
import type { Lang } from "../i18n";
import { settingsWords } from "../words";
import type { SessionScan, SessionState, SourceHealth } from "./SourceTypes";
import { formatDateTime } from "../dates";

export type SessionTool = (typeof AGENT_SESSIONS)[number];
export const sessionGuides: Record<string, { zh: string; en: string; keywords: string }> = guides;
export function findSessionTools(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return AGENT_SESSIONS.filter(({ label, id }) => {
    const terms = [label, id, sessionGuides[id]?.keywords].join(" ").toLowerCase();
    return words.every((word) => terms.includes(word));
  });
}

export function toolWasScanned(sessions: SessionState | undefined, tool: SessionState["tools"][number] | undefined) {
  return tool?.scanned ?? Boolean(tool?.scan || sessions?.scanned);
}

export function duration(minutes: number, lang: Lang) {
  const hours = Math.floor(minutes / 60),
    rest = minutes % 60;
  if (lang === "zh") return [hours && `${hours} 小时`, rest && `${rest} 分钟`].filter(Boolean).join(" ");
  return [hours && `${hours} hr`, rest && `${rest} min`].filter(Boolean).join(" ");
}

function readFailure(scan: SessionScan | null | undefined) {
  return scan === "no_transcript" || scan === "unavailable" || scan === "unrecognized";
}

export function sessionOverview(sessions: SessionState | undefined, health: SourceHealth | undefined, lang: Lang) {
  const { l } = settingsWords(lang);
  const failed = AGENT_SESSIONS.filter((tool) =>
    sessions?.tools.some((state) => state.source === tool.source && state.enabled && readFailure(state.scan)),
  );
  if (failed.length) {
    const names = failed.map((tool) => tool.label).join(l("、", ", "));
    return l(`${names} 有会话未能读取`, `Some sessions couldn't be read for ${names}`);
  }
  const quiet =
    health?.issues.flatMap((issue) => {
      if (issue.kind !== "quiet_source") return [];
      const state = sessions?.tools.find((tool) => tool.source === issue.source);
      if (state?.enabled === false || state?.scan === "waiting") return [];
      const time = duration(issue.foreground_minutes, lang);
      return [l(`${issue.tool}（约 ${time}）`, `${issue.tool} (about ${time} of use)`)];
    }) ?? [];
  return quiet.length
    ? l(
        `过去 24 小时，这台电脑使用 ${quiet.join("、")} 时没记到对话`,
        `Some sessions on this computer may be missing from the past 24 hours for ${quiet.join(", ")}.`,
      )
    : undefined;
}

export function sessionRow(
  tool: SessionTool,
  sessions: SessionState | undefined,
  health: SourceHealth | undefined,
  lang: Lang,
  recording: boolean,
  explainScope = false,
) {
  const { l } = settingsWords(lang);
  const state = sessions?.tools.find((row) => row.source === tool.source);
  const scan = state?.scan;
  const issue = health?.issues.find((issue) => issue.kind === "quiet_source" && issue.source === tool.source);
  const quiet = issue?.kind === "quiet_source" ? duration(issue.foreground_minutes, lang) : undefined;
  const last = formatDateTime(health?.session_last_received?.[tool.source], lang);
  const warning =
    !recording || !state?.enabled
      ? undefined
      : scan === "no_transcript"
        ? l("本机没有可读取的对话正文", "No readable local transcript")
        : scan === "unrecognized"
          ? l(
              "无法识别最近的会话格式，请检查 Tacit 更新",
              "Recent session format not recognized. Check for Tacit updates.",
            )
          : scan === "unavailable"
            ? l("暂时无法读取会话", "Sessions are temporarily unavailable.")
            : quiet && scan !== "waiting"
              ? l(
                  `近 24 小时内，使用约 ${quiet} 未记到对话`,
                  `No chats recorded during ${quiet} of use in the past 24 hours`,
                )
              : undefined;
  const status = last
    ? l(`最近入库 ${last}`, `Last saved ${last}`)
    : state?.enabled === false
      ? l("已关闭", "Off")
      : !scan && !quiet && !state?.installed && !explainScope
        ? undefined
        : !recording
          ? l("已暂停记录", "Recording paused")
          : !toolWasScanned(sessions, state)
            ? l("尚未扫描", "Not scanned yet")
            : !scan
              ? l("未找到本机会话", "No local sessions found")
              : scan === "waiting"
                ? l("等待保存", "Pending")
                : readFailure(scan)
                  ? undefined
                  : health?.session_last_received
                    ? l("已找到会话，尚无记录", "Sessions found, none recorded yet")
                    : l("已找到本机会话", "Local sessions found");
  const scope = explainScope
    ? sessionGuides[tool.id]?.[lang]
    : tool.id === "t3-code"
      ? l("Claude Code 和 Codex 由各自的开关控制", "Claude Code and Codex use their own switches")
      : undefined;
  const note =
    warning ??
    (recording && state?.enabled && scan === "waiting" && last
      ? l("有新对话等待保存", "New messages pending")
      : !scope && tool.id === "trae"
        ? l("无法记录加密会话", "Encrypted chats are unavailable")
        : !scope && tool.id === "doubaowork"
          ? l("仅记录本机缓存中的对话正文", "Only locally cached messages are available")
          : undefined);

  return { state, status, detail: [scope, note].filter(Boolean).join("\n"), warning };
}
