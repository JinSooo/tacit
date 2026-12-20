import { AGENT_SESSIONS, AGENT_TOOLS } from "../../packages/record/agent-tools.ts";
import { MAC_SCREEN_SOURCE, MAC_WECHAT_SOURCE, WINDOWS_SCREEN_SOURCE, WINDOWS_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import type { HubDB } from "./db.ts";
import { unionSpans } from "./durations.ts";

const minute = 60_000;
const day = 24 * 60 * minute;
const cacheMs = 5 * minute;
// 同一个应用里还有不读会话的用法时（Claude 桌面应用既能跑 Claude Code，也能直接聊天），前台时长说明不了漏记，不提示。
const sharedBundles = new Set(AGENT_TOOLS.flatMap(tool => !tool.source && tool.macBundle ? [tool.macBundle] : []));
// Editing code in the foreground does not establish that a chat was used.
const editors = new Set(["trae", "cursor", "vscode-copilot"]);
const macTools = AGENT_SESSIONS.flatMap(tool =>
  tool.macBundle && !sharedBundles.has(tool.macBundle) && !editors.has(tool.id) ? [{ ...tool, macBundle: tool.macBundle }] : []);
const sharedExecutables = new Set(AGENT_TOOLS.flatMap(tool => !tool.source ? tool.windowsExecutables ?? [] : []));
const windowsTools = AGENT_SESSIONS.flatMap(tool => {
  const apps = tool.windowsExecutables?.filter(app => !sharedExecutables.has(app));
  return apps?.length && !editors.has(tool.id) ? [{ ...tool, apps }] : [];
});
const toolsByScreen = {
  [MAC_SCREEN_SOURCE]: macTools.map(tool => ({ ...tool, apps: [tool.macBundle] })),
  [WINDOWS_SCREEN_SOURCE]: windowsTools,
};
type ScreenSource = keyof typeof toolsByScreen;
const bundles = JSON.stringify(macTools.map(tool => tool.macBundle));
const executables = JSON.stringify(windowsTools.flatMap(tool => tool.apps));
// T3 Code 托管多家 AI：Claude 和 Codex 的对话由各自的读取器记下，T3 读取器只记其余提供方。
// 在 T3 前台时，这几种记录有任意一种就不算漏记。
const hostedSources: Readonly<Record<string, readonly string[]>> = {
  "t3_code.session": ["t3_code.session", "claude_code.session", "codex.session"],
};

type Issue =
  | { kind: "quiet_source"; source: string; tool: string; foreground_minutes: number }
  | { kind: "wechat_ocr_only"; source: typeof MAC_WECHAT_SOURCE | typeof WINDOWS_WECHAT_SOURCE };
type WechatCounts = { ax: number; ocr: number };
type SourceHealth = { issues: Issue[]; wechat: WechatCounts };
const cache = new WeakMap<HubDB, { at: number; devices: Map<string, SourceHealth> }>();
const empty = (): SourceHealth => ({ issues: [], wechat: { ax: 0, ocr: 0 } });
const grace = 5 * minute;
type Span = [number, number];

function foregroundByApp(hub: HubDB, from: number, now: number) {
  const rows = hub.db.prepare<[string, string, number, number, string, string, string, number, string, string, string, string], { source: ScreenSource; device: string; app: string; start: number; end: string }>(`
    SELECT source, device, app, start, end FROM (
      SELECT source, device, json_extract(context,'$.app') AS app, t_start_ms AS start, t_end AS end
      FROM records WHERE source IN (?, ?) AND t_start_ms BETWEEN ? AND ? AND t_end IS NOT NULL
      UNION ALL
      SELECT source, device, json_extract(context,'$.app'), t_start_ms, t_end
      FROM records INDEXED BY records_span_end WHERE source IN (?, ?) AND source!='manual.correction' AND t_end IS NOT NULL
        AND julianday(t_end)>julianday(?) AND t_start_ms<?
    ) WHERE (source=? AND app IN (SELECT value FROM json_each(?)))
      OR (source=? AND app IN (SELECT value FROM json_each(?)))
  `).all(MAC_SCREEN_SOURCE, WINDOWS_SCREEN_SOURCE, from, now, MAC_SCREEN_SOURCE, WINDOWS_SCREEN_SOURCE,
    new Date(from).toISOString(), from, MAC_SCREEN_SOURCE, bundles, WINDOWS_SCREEN_SOURCE, executables);
  const bySource = new Map<ScreenSource, Map<string, Map<string, Span[]>>>();
  for (const { source, device, app, start, end } of rows) {
    const devices = bySource.get(source) ?? new Map<string, Map<string, Span[]>>();
    const byApp = devices.get(device) ?? new Map<string, Span[]>();
    const spans = byApp.get(app) ?? [];
    spans.push([Math.max(from, start), Math.min(now, Date.parse(end))]);
    byApp.set(app, spans);
    devices.set(device, byApp);
    bySource.set(source, devices);
  }
  return bySource;
}

function inspect(hub: HubDB, now: number) {
  const previous = cache.get(hub);
  if (previous && now >= previous.at && now - previous.at < cacheMs) return previous.devices;
  const devices = new Map<string, SourceHealth>();
  const health = (id: string) => {
    if (!devices.has(id)) devices.set(id, empty());
    return devices.get(id)!;
  };
  const from = now - day;
  // 限定到当天及跨越起点的会话，不能为每个空档向前扫描整库。
  const readSessions = hub.db.prepare<[string, string, number, number, string, string, number, string],
    { start: number; end: string | null }>(`
    SELECT t_start_ms AS start, t_end AS end FROM records WHERE source=? AND device=? AND t_start_ms BETWEEN ? AND ?
    UNION ALL
    SELECT t_start_ms, t_end FROM records INDEXED BY records_span_end
      WHERE source=? AND device=? AND source!='manual.correction' AND t_end IS NOT NULL
        AND t_start_ms<? AND julianday(t_end)>=julianday(?)`);
  for (const [screen, devices] of foregroundByApp(hub, from, now)) for (const [device, byApp] of devices) {
    for (const { apps, source, label } of toolsByScreen[screen]) {
      // 连续使用期间短暂切换窗口仍算同一次使用，空档不计入时长。
      const runs: { start: number; end: number; ms: number }[] = [];
      for (const [start, end] of unionSpans(apps.flatMap(app => byApp.get(app) ?? []))) {
        const last = runs.at(-1);
        if (last && start - last.end <= grace) { last.end = end; last.ms += end - start; }
        else runs.push({ start, end, ms: end - start });
      }
      if (runs.reduce((sum, run) => sum + run.ms, 0) < 30 * minute) continue;
      const earliest = from - grace;
      const sessions = (hostedSources[source] ?? [source]).flatMap(candidate =>
        readSessions.all(candidate, device, earliest, now, candidate, device, earliest, new Date(earliest).toISOString())
          .map(({ start, end }) => ({ start, end: end ? Date.parse(end) : start })));
      let quiet = 0;
      for (const { start, end, ms } of runs) {
        const recorded = sessions.some(s => s.start <= end + grace && s.end >= start - grace);
        if (!recorded) quiet += Math.max(0, ms - Math.max(0, end + grace - now));
      }
      if (quiet >= 30 * minute) health(device).issues.push({
        kind: "quiet_source", source, tool: label, foreground_minutes: Math.floor(quiet / minute),
      });
    }
  }

  // 导入的聊天不反映自动采集状态。基线和最近读法都只比较同一台设备。
  const recent = hub.db.prepare<[string, string, number, number], WechatCounts & { source: typeof MAC_WECHAT_SOURCE | typeof WINDOWS_WECHAT_SOURCE; device: string }>(`
    SELECT source, device, count(*) FILTER (WHERE json_extract(capture,'$.method')='ax') AS ax,
      count(*) FILTER (WHERE json_extract(capture,'$.method')='ocr') AS ocr
    FROM records WHERE source IN (?, ?) AND t_start_ms>=? AND t_start_ms<=? GROUP BY source, device
  `).all(MAC_WECHAT_SOURCE, WINDOWS_WECHAT_SOURCE, from, now);
  const historicallyAX = hub.db.prepare(`SELECT
    count(*) FILTER (WHERE json_extract(capture,'$.method')='ax') >
    count(*) FILTER (WHERE json_extract(capture,'$.method')='ocr') AS preferred
    FROM records WHERE source=? AND device=? AND t_start_ms>=? AND t_start_ms<?`);
  for (const { source, device, ax, ocr } of recent) {
    const counts = health(device).wechat;
    counts.ax += ax;
    counts.ocr += ocr;
    if (!ax && ocr >= 20 && historicallyAX.pluck().get(source, device, from - 7 * day, from)) {
      health(device).issues.push({ kind: "wechat_ocr_only", source });
    }
  }
  cache.set(hub, { at: now, devices });
  return devices;
}

export function sourceHealth(hub: HubDB, now: number, device?: string): SourceHealth {
  const devices = inspect(hub, now);
  if (device) return devices.get(device) ?? empty();
  const total = empty();
  for (const state of devices.values()) {
    total.issues.push(...state.issues);
    total.wechat.ax += state.wechat.ax;
    total.wechat.ocr += state.wechat.ocr;
  }
  return total;
}
