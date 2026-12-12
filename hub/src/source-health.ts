import { AGENT_SESSIONS, AGENT_TOOLS } from "../../packages/record/agent-tools.ts";
import { MAC_SCREEN_SOURCE, MAC_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import type { HubDB } from "./db.ts";
import { unionSpans } from "./durations.ts";

const minute = 60_000;
const day = 24 * 60 * minute;
const cacheMs = 5 * minute;
// 同一个应用里还有不读会话的用法时（Claude 桌面应用既能跑 Claude Code，也能直接聊天），前台时长说明不了漏记，不提示。
const sharedBundles = new Set(AGENT_TOOLS.flatMap(tool => !tool.source && tool.macBundle ? [tool.macBundle] : []));
const macTools = AGENT_SESSIONS.flatMap(tool =>
  tool.macBundle && !sharedBundles.has(tool.macBundle) ? [{ ...tool, macBundle: tool.macBundle }] : []);
const bundles = JSON.stringify(macTools.map(tool => tool.macBundle));
// T3 Code 托管多家 AI：Claude 和 Codex 的对话由各自的读取器记下，T3 读取器只记其余提供方。
// 在 T3 前台时，这几种记录有任意一种就不算漏记。
const hostedSources: Readonly<Record<string, readonly string[]>> = {
  "t3_code.session": ["t3_code.session", "claude_code.session", "codex.session"],
};

type Issue =
  | { kind: "quiet_source"; source: string; tool: string; foreground_minutes: number }
  | { kind: "wechat_ocr_only"; source: typeof MAC_WECHAT_SOURCE };
type WechatCounts = { ax: number; ocr: number };
type SourceHealth = { issues: Issue[]; wechat: WechatCounts };
const cache = new WeakMap<HubDB, { at: number; result: SourceHealth }>();

function foregroundByApp(hub: HubDB, from: number, now: number) {
  const rows = hub.db.prepare<[string, number, number, string, string, number, string], { app: string; start: number; end: string }>(`
    SELECT app, start, end FROM (
      SELECT json_extract(context,'$.app') AS app, t_start_ms AS start, t_end AS end
      FROM records WHERE source=? AND t_start_ms BETWEEN ? AND ? AND t_end IS NOT NULL
      UNION ALL
      SELECT json_extract(context,'$.app'), t_start_ms, t_end
      FROM records INDEXED BY records_span_end WHERE source=? AND source!='manual.correction' AND t_end IS NOT NULL
        AND julianday(t_end)>julianday(?) AND t_start_ms<?
    ) WHERE app IN (SELECT value FROM json_each(?))
  `).all(MAC_SCREEN_SOURCE, from, now, MAC_SCREEN_SOURCE, new Date(from).toISOString(), from, bundles);
  const byApp = new Map<string, [number, number][]>();
  for (const { app, start, end } of rows) {
    const spans = byApp.get(app) ?? [];
    spans.push([Math.max(from, start), Math.min(now, Date.parse(end))]);
    byApp.set(app, spans);
  }
  return byApp;
}

export function sourceHealth(hub: HubDB, now: number): SourceHealth {
  const previous = cache.get(hub);
  if (previous && now >= previous.at && now - previous.at < cacheMs) return previous.result;

  const from = now - day;
  const issues: Issue[] = [];
  const byApp = foregroundByApp(hub, from, now);
  const hasSession = hub.db.prepare("SELECT 1 FROM records WHERE source=? AND t_start_ms BETWEEN ? AND ? LIMIT 1");
  for (const { macBundle, source, label } of macTools) {
    const foregroundMs = unionSpans(byApp.get(macBundle) ?? []).reduce((ms, [start, end]) => ms + end - start, 0);
    const foregroundMinutes = Math.floor(foregroundMs / minute);
    const recorded = (hostedSources[source] ?? [source]).some(candidate => hasSession.get(candidate, from, now));
    if (foregroundMinutes >= 30 && !recorded) {
      issues.push({ kind: "quiet_source", source, tool: label, foreground_minutes: foregroundMinutes });
    }
  }

  // Imported chats have no bearing on whether WeChat's automatic reading has fallen back to OCR.
  const wechatCounts = hub.db.prepare<[string, number, number], WechatCounts>(`
    SELECT count(*) FILTER (WHERE json_extract(capture,'$.method')='ax') AS ax,
      count(*) FILTER (WHERE json_extract(capture,'$.method')='ocr') AS ocr
    FROM records WHERE source=? AND t_start_ms>=? AND t_start_ms<?
  `);
  const wechat = wechatCounts.get(MAC_WECHAT_SOURCE, from, now + 1)!;
  if (wechat.ax === 0 && wechat.ocr >= 20) {
    const baseline = wechatCounts.get(MAC_WECHAT_SOURCE, from - 7 * day, from)!;
    if (baseline.ax > baseline.ocr) issues.push({ kind: "wechat_ocr_only", source: MAC_WECHAT_SOURCE });
  }
  const result = { issues, wechat };
  cache.set(hub, { at: now, result });
  return result;
}
