import type { HubResponse } from "./api";
import type { DayView, HistoryRecord, Pending, Project, Source, StatusSnapshot, TimelineItem } from "./backendTypes";
import { localDay, shiftDay, toDayKey } from "./dates";
import { detectLang } from "./i18n";

const params = new URLSearchParams(window.location.search);
const scenario = params.get("mock") ?? "timeline";
const lang = detectLang(params.get("lang") ?? undefined);
const text = (zh: string, en: string) => lang === "zh" ? zh : en;
const today = toDayKey();
const earlier = shiftDay(today, -2);
const older = shiftDay(today, -9);
const at = (day: string, time: string) => new Date(`${day}T${time}:00`).toISOString();
const projects: Project[] = [
  { id: "seed-library", name: text("种子图书馆", "Seed Library"), brief: text("春季换种活动的借阅流程已确认。", "The spring seed exchange has a borrowing plan."), last_ms: Date.now() },
  { id: "bird-atlas", name: text("候鸟图册", "Migratory Bird Atlas"), brief: text("第一版收录六种常见候鸟。", "The first edition covers six common migratory birds."), last_ms: Date.now() - 1_000 },
  { id: "ceramic-guide", name: text("陶艺导览", "Ceramics Walk"), last_ms: localDay(older).getTime() },
];
const records = new Map<string, HistoryRecord>();
const days = new Map<string, DayView>();
const pending: Pending[] = scenario === "pending"
  ? [{ id: "pending-seeds", kind: "project", payload: { project_id: "seed-library" } }]
  : [];

function record(day: string, id: string, source: string, title: string, body: string, start: string, end?: string, app?: string) {
  const row: HistoryRecord = {
    id, source, title, body, t_start: at(day, start), t_end: end ? at(day, end) : null,
    context: app ? { app } : undefined, sensitivity: "normal",
  };
  records.set(id, row);
  return row;
}
function activity(id: string, title: string, description: string, inputs: HistoryRecord[], project?: string): TimelineItem {
  const first = inputs[0];
  return {
    id, title, description, t_start: first.t_start, t_end: first.t_end ?? first.t_start,
    active_seconds: first.t_end ? (Date.parse(first.t_end) - Date.parse(first.t_start)) / 1000 : 0,
    sources: [first.source], apps: [{ source: first.source, app: first.context?.app }],
    record_ids: inputs.map(row => row.id), project_id: project,
  };
}
function seedDay(day: string, prefix: string) {
  const title = text("确定换种活动的登记流程", "Settled the seed exchange check-in");
  const seed = record(day, prefix + "-seed", "codex.session", title, text(
    "[我] 每包种子需要写什么？\n[AI] 用三项就够：植物名称、采收日期、适合播种的月份。\n[我] 好，现场再准备一张填写好的样例。",
    "[我] What should go on each seed packet?\n[AI] Three things are enough: plant name, harvest date, and sowing month.\n[我] Let’s put a filled-out example on the check-in table.",
  ), "10:24", "10:46");
  const screen = record(day, prefix + "-screen", "windows.screen", text("换种活动草案", "Seed exchange draft"),
    text("种子\n登记表\n填写样例", "Seeds\nCheck-in\nExample"), "10:25", "10:27", "code.exe");
  const note = record(day, prefix + "-note", "manual.note", text("图册先收六种候鸟", "Start the atlas with six species"),
    text("第一版每种候鸟只留一张侧脸和一张飞行照片。", "Keep one profile and one in-flight photo per bird in the first edition."), "09:10");
  const browser = record(day, prefix + "-browser", "windows.browser", text("查看志愿者值班表", "Checked the volunteer rota"),
    text("周六上午已排两人。", "Two volunteers are scheduled for Saturday morning."), "08:42", "08:45", "firefox.exe");
  const items = [
    { ...activity(prefix + "-activity-seed", title, text(
      "种子包装只写植物名、采收日期和播种月。现场放一份填好的样例，志愿者照着就能登记。",
      "Seed packets need the plant name, harvest date, and sowing month. A filled-out example will sit on the check-in table.",
    ), [seed, screen], "seed-library"), thread_id: "seed-exchange" },
    activity(prefix + "-activity-atlas", note.title, text(
      "定下第一版的六种候鸟，每种各选一张侧脸和飞行照片。",
      "Picked the six species for the first edition, with a profile and an in-flight photo for each.",
    ), [note], "bird-atlas"),
    activity(prefix + "-activity-browser", browser.title, text("周六早班已有两位志愿者。", "Two volunteers are covering Saturday’s first shift."), [browser], "seed-library"),
  ];
  const drafts: TimelineItem[] = [];
  if (day === today && ["timeline", "drafts"].includes(scenario)) {
    const title = text("给候鸟照片补拍摄地点", "Add locations to the bird photos");
    const excerpt = text("先按河口和芦苇地分组，同一地点的照片放在一起。", "Group the photos by estuary and reed bed so shots from the same place stay together.");
    const draft = record(day, "today-draft", "claude_code.session", title, "[我] " + excerpt, "11:08", "11:14");
    drafts.push({ ...activity("draft-atlas", title, "", [draft], "bird-atlas"), excerpt });
  }
  if (day === today && scenario === "unprocessed") {
    record(day, "recent-note", "manual.note", text("调整借阅台", "Move the lending table"),
      text("借阅台移到窗边，给入口留出一条通道。", "Put the lending table by the window to leave a clear aisle."), "11:12");
    record(day, "recent-chat", "codex.session", text("邀请第二组志愿者", "Invite the second volunteer group"),
      text("给周六下午的志愿者发一份场地示意图。", "Send the Saturday afternoon volunteers a map of the venue."), "11:34", "11:40");
    record(day, "recent-background", "windows.screen", text("场地示意图", "Venue map"), "", "11:38", "11:39", "explorer.exe");
  }
  if (day === today && scenario === "empty") {
    for (const id of [seed.id, screen.id, note.id, browser.id]) records.delete(id);
    days.set(day, { date: day, detail: null, drafts: [] });
    return;
  }
  days.set(day, {
    date: day,
    detail: {
      summary: text(
        "种子图书馆确定了春季换种活动的登记流程，周六早班已有人值守。候鸟图册定下第一版的六种候鸟和配图规则。",
        "Seed Library settled how people will check in for the spring exchange and filled Saturday’s first shift. Migratory Bird Atlas chose six species and set a consistent format for their photos.",
      ), cutoff: at(day, "10:48"), items,
    },
    ...(scenario === "unprocessed" && day === today ? {} : { drafts }),
  });
}
seedDay(today, "today");
seedDay(earlier, "earlier");
const pottery = record(older, "old-ceramics", "manual.note", text("标好陶艺路线的入口", "Marked the entrance for the ceramics walk"),
  text("从南门进，沿两处展柜走到拉坯区。", "Enter through the south gate and pass two displays on the way to the throwing area."), "15:12");
days.set(older, { date: older, detail: { items: [activity("old-activity", pottery.title, pottery.body, [pottery], "ceramic-guide")] } });

let snapshot: StatusSnapshot = {
  lang, paused: false,
  hub: scenario === "offline" ? { state: "failed", message: text("后台服务未启动", "Background service isn’t running") } : { state: "running" },
  settings: { agentSessions: true, browser: true, screen: true },
  agentSessions: { running: false, lastRunAt: at(today, "10:50"), accepted: 4 },
  browser: { running: false, lastRunAt: at(today, "10:45"), accepted: 2 },
  screen: { acceptedTotal: 12, lastRunAt: at(today, "10:48"), outboxFiles: 0 },
};

const response = (body: unknown, status = 200): HubResponse => ({ status, body });

function removeProject(id: string) {
  const index = projects.findIndex(project => project.id === id);
  if (index >= 0) projects.splice(index, 1);
  for (const day of days.values()) {
    for (const item of [...(day.detail?.items ?? []), ...(day.drafts ?? [])]) {
      if (item.project_id === id) item.project_id = null;
    }
  }
}

function request(args: Record<string, unknown>): HubResponse {
  if (snapshot.hub.state === "failed") throw new Error("background_unavailable");
  const path = String(args.path);
  const method = String(args.method);
  const query = (args.query ?? {}) as Record<string, string>;
  const body = (args.body ?? {}) as Record<string, unknown>;
  const parts = path.split("/").map(decodeURIComponent);
  const id = parts[3];

  if (path === "/v1/status") return response({ distill: {
    config_error: scenario === "setup" ? "model" : null, last_ok_at: scenario === "setup" ? null : at(today, "10:48"),
  } });
  if (path === "/v1/settings/agents") return response({ tools: [
    { id: "codex", label: "Codex", installed: true, connected: scenario !== "setup" },
  ] });
  if (path === "/v1/distill/requests") return response({ requests: [] });
  if (path === "/v1/projects") return response({ projects });
  if (parts[2] === "projects" && method === "DELETE") {
    removeProject(id);
    return response({ removed: true });
  }
  if (path === "/v1/pending") return response({ pending });
  if (parts[2] === "pending" && method === "POST") {
    const index = pending.findIndex(item => item.id === id);
    if (index < 0) return response(null, 404);
    const projectId = pending[index].payload.project_id;
    const project = projects.find(project => project.id === projectId);
    if (project && body.action === "rename" && typeof body.name === "string") project.name = body.name;
    if (project && ["ignore", "merge_into"].includes(String(body.action))) removeProject(project.id);
    pending.splice(index, 1);
    return response({ resolved: true });
  }
  if (path === "/v1/days/active") {
    const dates = [...new Set([...records.values()].map(row => toDayKey(new Date(row.t_start))))];
    return response({ month: query.month, dates: dates.filter(date => date.startsWith(query.month)).sort() });
  }
  if (parts[2] === "days" && parts[4] === "segments") {
    const day = days.get(id);
    const activity = day?.detail?.items?.find(item => item.id === parts[5]);
    if (!activity || !day?.detail) return response(null, 404);
    if (method === "PATCH" && typeof body.description === "string") {
      activity.description = body.description;
      return response({ item: activity });
    }
    if (method === "DELETE") {
      activity.record_ids?.forEach(recordId => records.delete(recordId));
      day.detail.items = day.detail.items?.filter(item => item.id !== activity.id);
      day.detail.summary = null;
      return response({ deleted: activity.record_ids?.length ?? 0 });
    }
  }
  if (parts[2] === "days" && id) return days.has(id) ? response(days.get(id)) : response(null, 404);
  if (parts[2] === "records" && id) return records.has(id) ? response(records.get(id)) : response(null, 404);
  if (path === "/v1/records") {
    const from = query.from ? Date.parse(query.from) : -Infinity;
    const to = query.to ? Date.parse(query.to) : Infinity;
    const result = [...records.values()].filter(row => Date.parse(row.t_start) >= from && Date.parse(row.t_start) <= to)
      .sort((a, b) => b.t_start.localeCompare(a.t_start)).slice(0, Number(query.limit ?? 50));
    return response({ records: result, next_cursor: null });
  }
  return response(null, 404);
}

const sourceKeys: Record<Source, keyof StatusSnapshot["settings"]> = { "agent-sessions": "agentSessions", browser: "browser", screen: "screen" };

export function mockCommand(name: string, args: Record<string, unknown> = {}): unknown {
  switch (name) {
    case "get_status": return structuredClone(snapshot);
    case "toggle_pause":
      snapshot = { ...snapshot, paused: !snapshot.paused };
      return structuredClone(snapshot);
    case "set_source_enabled": {
      const key = sourceKeys[args.source as Source];
      snapshot = { ...snapshot, settings: { ...snapshot.settings, [key]: Boolean(args.enabled) } };
      return structuredClone(snapshot);
    }
    case "sync_plugins_now":
    case "open_logs_folder": return undefined;
    case "catch_up_today":
    case "app_icon": return null;
    case "update_notice": return scenario === "update" ? { version: "0.1.1" } : null;
    case "hub_request": return structuredClone(request(args));
    default: throw new Error("Unknown browser fixture command");
  }
}
