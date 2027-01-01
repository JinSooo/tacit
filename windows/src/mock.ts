import { clone as structuredClone } from "./mockSettings";
import { demoSegmentCut } from "./segment-delete/demo";
import { demoImport } from "./wechat-import/demo";
import type { ImportAction } from "./wechat-import/types";
import { AGENT_SESSIONS } from "../../packages/record/agent-tools";
import { readableTurns, timedTranscriptRows } from "../../packages/record/conversation-transcript";
import { toLocalIso } from "../../packages/record/identity";
import { speakerDisplayName } from "./audioWords";
import type { ScreenExclusions, SessionState } from "./settings/SourceTypes";
import type { HubResponse, RecordCorrection } from "./api";
import type { DayView, Fact, HistoryGroups, HistoryRecord, Pending, Project, SaveIssue, Source, StatusSnapshot, TaskDetail, TaskSummary, TimelineItem } from "./backendTypes";
import { localDay, shiftDay, toDayKey } from "./dates";
import { createMockSettings } from "./mockSettings";
import { detectLang } from "./i18n";
import type { DeviceSettings } from "./settingsTypes";

// Synthetic records for the isolated NSH test host.
export function fixture(params = new URLSearchParams("lang=zh")) {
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
    : scenario === "voice"
      ? [{ id: "pending-voice", kind: "voice", payload: {
        speaker_id: "speaker-a", label: "说话人 A", conversations: 3, seconds: 187,
        samples: [
          { id: "sample-1", mime: "audio/wav", at: new Date(Date.now() - 3 * 3_600_000).toISOString(), said: undefined },
          { id: "sample-2", mime: "audio/wav", at: new Date(Date.now() - 26 * 3_600_000).toISOString(), said: text("明天下午三点评审发布方案", "Let’s review the release plan tomorrow at three") },
        ],
        samples_pending: false,
      } }]
      : [];

  function record(day: string, id: string, source: string, title: string, body: string, start: string, end?: string, app?: string) {
    const row: HistoryRecord = {
      id, source, title, body, t_start: at(day, start), t_end: end ? at(day, end) : null,
      context: app ? { app } : undefined, device: "win-sample01", sensitivity: "normal",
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
      "[我] 每包种子需要写什么？\n\n[AI] 用三项就够：植物名称、采收日期、适合播种的月份。\n\n[我] 好，现场再准备一张填写好的样例。",
      "[我] What should go on each seed packet?\n\n[AI] Three things are enough: plant name, harvest date, and sowing month.\n\n[我] Let’s put a filled-out example on the check-in table.",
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
    if (day === today && ["empty", "empty-views"].includes(scenario)) {
      for (const id of [seed.id, screen.id, note.id, browser.id]) records.delete(id);
      days.set(day, { date: day, detail: null, drafts: [] });
      return;
    }
    days.set(day, {
      date: day,
      day_start:localDay(day).toISOString(),day_end:localDay(shiftDay(day,1)).toISOString(),
      detail: {
        summary: text(
          "种子图书馆确定了春季换种活动的登记流程，周六早班已有人值守。候鸟图册定下第一版的六种候鸟和配图规则。",
          "Seed Library settled how people will check in for the spring exchange and filled Saturday’s first shift. Migratory Bird Atlas chose six species and set a consistent format for their photos.",
        ), cutoff: at(day, "10:48"), items,
        timeline: [
          { start: "08:42", end: "09:20", text: text("晨间安排", "Morning plans") },
          { start: "10:24", end: "10:46", text: text("换种登记", "Exchange check-in") },
        ],
      },
      ...(scenario === "unprocessed" && day === today ? {} : { drafts }),
    });
  }
  seedDay(today, "today");
  seedDay(earlier, "earlier");

  // A recorded conversation (windows.audio): the stored transcript, and what the service reads out of it.
  const conversationLines: [string, string, string, string][] = [
    ["10:02:11", "我", "明天下午三点评审发布方案。", "Let’s review the release plan tomorrow at three."],
    ["10:02:19", "对方", "好，我提前把幻灯片准备好。", "Good, I’ll have the slides ready beforehand."],
    ["10:02:32", "我", "测试报告周五之前发给大家。", "I’ll send the test report to everyone before Friday."],
    ["10:02:44", "对方", "预算先按保守的方案走。", "Let’s keep the budget conservative for now."],
    ["10:03:05", "我", "好，那就这样定了，我来整理纪要。", "Agreed, I’ll write up the notes."],
  ];
  if (["conversation", "voice", "segment-delete"].includes(scenario)) {
    const body = conversationLines.map(([time, who, zh, en]) => `[${time}] ${who}：${text(zh, en)}`).join("\n");
    const conversation = record(today, "conversation-1", "windows.audio", text("对话 · 10:02–10:04 · 我、对方", "Conversation · 10:02–10:04 · Me, Speaker"), body, "10:02", "10:04");
    const item = activity("activity-conversation", text("定下发布评审时间", "Settled the release review time"), text(
      "约好明天下午三点评审发布方案，测试报告周五前发出，预算先按保守方案。",
      "Set the release review for tomorrow at three, the test report goes out before Friday, and the budget stays conservative.",
    ), [conversation], "seed-library");
    const detail = days.get(today)?.detail;
    if (detail) { detail.items = [...(detail.items ?? []), item]; }
  }
  function conversationDetail(recordId: string) {
    const row = records.get(recordId);
    if (!row || row.source !== "windows.audio") return null;
    if (scenario === "segment-delete" && row.id.endsWith("-remaining")) return {
      id: row.id, record_ids: [row.id], start: row.t_start, end: row.t_end, app: null,
      state: "short", title: null, summary: null, points: [], turns: [],
      records: [{ id: row.id, t_start: row.t_start, t_end: row.t_end, body: row.body }],
    };
    // The clocks in the transcript use local time. Keep the offset when matching them to their original lines.
    const start = toLocalIso(Date.parse(row.t_start));
    const lines = timedTranscriptRows(row.body, start, row.source).map(line => ({
      ...line, source: { record_id: row.id, revision_id: row.id, line_index: line.line_index },
    }));
    return {
      id: row.id, record_ids: [row.id], start, end: row.t_end ?? start, app: null, state: "ready" as const,
      title: text("发布评审安排", "Release review plan"),
      summary: text(
        "两人约定明天下午三点评审发布方案，对方提前备好幻灯片；测试报告周五前发出，预算先按保守方案走。",
        "The two agreed to review the release plan tomorrow at three, with the slides ready beforehand. The test report goes out before Friday and the budget stays conservative.",
      ),
      points: [
        text("评审时间：明天下午三点", "Review: tomorrow at three"),
        text("测试报告周五前发给大家", "Test report goes out before Friday"),
        text("预算先按保守方案", "Budget stays conservative"),
      ],
      turns: readableTurns(lines, label => speakerDisplayName(label, lang)),
      records: [{ id: row.id, t_start: start, t_end: row.t_end, body: row.body, ...(scenario === "segment-delete" && { segment_cut: true }) }],
    };
  }
  const pottery = record(older, "old-ceramics", "manual.note", text("标好陶艺路线的入口", "Marked the entrance for the ceramics walk"),
    text("从南门进，沿两处展柜走到拉坯区。", "Enter through the south gate and pass two displays on the way to the throwing area."), "15:12");
  days.set(older, { date: older, detail: { items: [activity("old-activity", pottery.title, pottery.body, [pottery], "ceramic-guide")] } });

  if (scenario === "empty-views") {
    records.clear();
    days.clear();
    days.set(today, { date: today, detail: null, drafts: [] });
  }

  const taskId = "seed-exchange";
  const personalTaskId = "organize-recipe-notes";
  const tasks: TaskSummary[] = [
    { id: taskId, status: "active", project_id: "seed-library", title: text("筹备春季换种活动", "Prepare the spring seed exchange"),
      brief: text("登记表和种子包装的写法都已确定。", "The check-in form and seed packet labels are settled.") },
    { id: personalTaskId, status: "paused", title: text("整理食谱卡", "Organize the recipe cards") },
  ];
  const facts: Fact[] = [
    { id: "fixture-check-in", kind: "decision", text: text("登记台放一份填写示例。", "Put a completed example at the check-in table."),
      thread_id: taskId, project_id: "seed-library", origin: "llm", evidence: ["earlier-seed"] },
    { id: "fixture-labels", kind: "decision", text: text("种子标签保留植物名、采收日期和播种月。", "Use plant name, harvest date, and sowing month on each label."),
      thread_id: taskId, project_id: "seed-library", origin: "llm", evidence: ["today-seed"] },
    { id: "fixture-envelopes", kind: "open", text: text("还需清点空信封。", "How many spare envelopes are available?"),
      thread_id: taskId, project_id: "seed-library", origin: "llm", evidence: ["today-seed"] },
    { id: "fixture-signage", kind: "open", text: text("还需确认登记台的指示牌放哪。", "Where should the check-in sign go?"),
      thread_id: taskId, project_id: "seed-library", origin: "llm", evidence: ["earlier-seed"] },
  ];

  if (["detailed", "detailed-multiple-devices", "long-history", "project-history"].includes(scenario)) {
    const item = days.get(today)?.detail;
    const screen = record(today, "fixture-omitted", "windows.screen", text("活动登记表", "Exchange register"),
      text("活动\n日期\n负责人\n登记台签到表需要填写活动名称和负责人。", "Exchange\nDate\nContact\nInclude the event name and its contact person on the register."), "12:02", "12:10", "code.exe");
    if (scenario !== "detailed") screen.device = "win-sample02";
    if (item) item.omitted_record_ids = [screen.id];
    const recipe = record(today, "fixture-recipe", "manual.note", text("食谱卡按季节归档", "Filed recipe cards by season"),
      text("把秋天的四张食谱和冬天的九张食谱放到分隔页后。", "Filed four autumn recipes and nine winter recipes behind separate dividers."), "17:20");
    item?.items?.push({ ...activity("fixture-recipe-activity", recipe.title, recipe.body, [recipe]), thread_id: personalTaskId });
  }

  if (scenario === "long-history") {
    const sources = ["windows.screen", "windows.browser", "codex.session", "claude_code.session", "manual.note"];
    const apps = ["code.exe", "firefox.exe", undefined, undefined, undefined];
    const clock = (minutes: number) => [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, "0")).join(":");
    for (let i = 0; i < 640; i++) {
      const lane = i % sources.length;
      const minutes = 360 + i;
      const label = text(`社区花园巡检 ${i + 1}`, `Community garden check ${i + 1}`);
      const row = record(today, `long-${i}`, sources[lane], label,
        text("检查木箱里的育苗标签，再把浇水日期记入值班表。", "Checked the seedling labels in the wooden tray and recorded the watering date."),
        clock(minutes), clock(minutes + 1), apps[lane] && `sample-${i % 35}-${apps[lane]}`);
      if (!apps[lane]) row.context = { app: `sample-${i % 105}` };
      row.device = i % 4 ? "win-sample01" : "win-sample02";
    }
  }

  if (scenario === "project-history") {
    for (let i = 4; i < 21; i++) {
      const date = shiftDay(today, -i);
      const id = `project-day-${i}`;
      const title = text(`换种准备第 ${21 - i} 次检查`, `Seed exchange prep check ${21 - i}`);
      const row = record(date, id, "manual.note", title,
        text("核对样例和志愿者名单。", "Checked the sample and the volunteer list."), "10:15");
      const item = { ...activity(id, title, row.body, [row], "seed-library"), thread_id: taskId };
      const detail = days.get(date)?.detail;
      if (detail) detail.items?.push(item);
      else days.set(date, { date, detail: { items: [item] } });
    }
  }

  function allKeywords(q: string, body: string) {
    const target = body.normalize("NFKC").toLowerCase();
    return q.normalize("NFKC").trim().toLowerCase().split(/\s+/).every(word => target.includes(word));
  }

  function listRecords(query: Record<string, string>) {
    const from = query.from ? Date.parse(query.from) : -Infinity;
    const to = query.to ? Date.parse(query.to) : Infinity;
    return [...records.values()].filter(row => {
      const start = Date.parse(row.t_start);
      return start >= from && start <= to && (!query.source || query.source === row.source) && (!query.q || allKeywords(query.q, row.title + "\n" + row.body));
    }).sort((a, b) => b.t_start.localeCompare(a.t_start) || b.id.localeCompare(a.id));
  }

  function historyGroups(query: Record<string, string>): HistoryGroups {
    const open = new Map<string, HistoryGroups["segments"][number]>();
    const segments: HistoryGroups["segments"] = [];
    const byRecord = new Map([...days.values()].flatMap(day => (day.detail?.items ?? []).flatMap(item =>
      (item.record_ids ?? []).map(id => [id, item] as const))));
    for (const row of listRecords(query)) {
      const item = byRecord.get(row.id);
      const task = tasks.find(task => task.id === item?.thread_id);
      const start = Date.parse(row.t_start);
      const key = task ? task.id : row.context?.app ?? row.source;
      const previous = open.get(key);
      if (previous && previous.start_ms - start <= 10 * 60_000) {
        previous.start_ms = start;
        previous.record_ids.unshift(row.id);
      } else {
        const segment = { id: row.id, start_ms: start, thread: task ? { ...task, brief: task.brief ?? null, project_id: item?.project_id ?? null } : null,
          apps: [{ source: row.source, app: row.context?.app }], record_ids: [row.id] };
        open.set(key, segment);
        segments.push(segment);
      }
    }
    return { segments, conversations: [] };
  }

  function removeRecord(id: string) {
    records.delete(id);
    for (const day of days.values()) {
      if (day.detail?.items?.some(item => item.record_ids?.includes(id))) {
        day.detail.items = day.detail.items.filter(item => !item.record_ids?.includes(id));
        day.detail.summary = null;
      }
      if (day.detail?.omitted_record_ids) day.detail.omitted_record_ids = day.detail.omitted_record_ids.filter(omitted => omitted !== id);
      if (day.drafts) day.drafts = day.drafts.filter(item => !item.record_ids?.includes(id));
    }
  }

  let snapshot: StatusSnapshot = {
    lang, paused: scenario === "welcome",
    ...(scenario === "settings-sources" && { sourceDevice: "win-sample01" }),
    ...(scenario === "welcome" && { initialHistoryChoice: true, firstSpeechModelDownload: true }),
    hub: ["offline", "settings-offline"].includes(scenario) ? { state: "failed", message: text("后台服务未启动", "Background service isn’t running") } : { state: "running" },
    remote: {
      mode: "local", generation: 0, binding_error: null, hub_id: null, hub_name: null,
      device_id: null, role: null, channel: null, frozen: false, has_relay: false,
      direct_origin: null, import: null, local_backup: null, retained: [],
    },
    settings: { agentSessions: true, browser: true, screen: true, ocr: true, audio: true, wechat: false, wechatAdded: false },
    wechat: { added: 0 },
    agentSessions: { running: false, lastRunAt: scenario === "settings-sources"
      ? new Date(Date.now() - 10 * 60_000).toISOString() : at(today, "10:50"), accepted: 4 },
    browser: { running: false, lastRunAt: at(today, "10:45"), accepted: 2 },
    screen: { acceptedTotal: 12, lastRunAt: at(today, "10:48"), ocrLanguage: scenario === "ocr-english" ? "english" : "chinese" },
    delivery: scenario.startsWith("delivery-") ? { waiting: 12, issue: scenario.slice(9) as SaveIssue } : { waiting: 0 },
    audio: {
      state: "recording", today: 2, pending: 1, micDevice: "Array Microphone", lastSavedAt: at(today, "10:40"), unreadable: 0,
      micIssue: scenario === "mic-blocked" ? "blocked" : scenario === "mic-silent" ? "silent" : scenario === "mic-quiet" ? "quiet" : null,
      micReport: scenario === "audio-interrupted"
        ? { phase: "interrupted", reason: "stream", interruptedAt: at(today, "10:42") } : undefined,
      sysReport: scenario === "audio-interrupted" ? { phase: "receiving" } : undefined,
    },
  };
  const remoteScenario = scenario.startsWith("rb-") && !["rb-local", "rb-retained"].includes(scenario);
  if (scenario === "rb-retained") {
    snapshot.remote!.unfinished_pairing = true;
    snapshot.remote!.retained = [{ hub_id: "hub-sample02", hub_name: text("书房电脑", "Study computer"), device_id: "win-sample09", frozen: false }];
  }
  if (scenario === "settings-linked" || remoteScenario) snapshot.remote = {
    ...snapshot.remote!, mode: "remote", generation: 1, role: "admin", hub_id: "hub-example", hub_name: text("书房电脑", "Study computer"),
    channel: { kind: "direct", origin: "http://192.168.0.20:47824" }, direct_origin: "http://192.168.0.20:47824",
    local_backup: {
      exists: scenario !== "rb-empty", path: "C:\\Example\\Tacit", can_delete: true,
      frozen_at: at(earlier, "12:30"), bytes: 4_526_991, private_count: 3, unuploaded_count: 2, last_reconciled_at: at(today, "10:50"),
    },
  };
  if (remoteScenario && snapshot.remote) {
    const remote = snapshot.remote;
    const syncing = scenario === "rb-upload" || scenario === "rb-paused";
    remote.import = {
      active: scenario === "rb-upload", paused: scenario === "rb-paused", finished: !syncing, total: 42, private_count: 3,
      confirmed: syncing ? 12 : 40, counts: { added: 10, exists: 2, deleted: 0, conflict: 0, rejected: 0 }, last_error: null,
      issues: scenario === "rb-issues" ? [
        { id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", category: "record_conflict" },
        { id: "01ARZ3NDEKTSV4RRFFQ69G5FAW", category: "batch_too_large" },
      ] : [],
    };
    if (syncing) remote.local_backup = { ...remote.local_backup!, can_delete: false, delete_block: "import_in_progress" };
    if (scenario === "rb-mailbox") {
      remote.channel = { kind: "relay" };
      remote.has_relay = true;
      remote.direct_origin = null;
    }
    if (scenario === "rb-frozen") {
      remote.frozen = true;
      remote.channel = { kind: "offline" };
    }
    if (scenario === "rb-interrupted") {
      remote.recovery = "return";
      remote.local_backup = { ...remote.local_backup!, can_delete: false, delete_block: "returning" };
    }
    if (scenario === "rb-repair") {
      remote.recovery = "repair";
      remote.can_cancel_repair = true;
    }
    if (scenario === "rb-recover") remote.recovery = "switch";
  }
  let microphone = "builtin";
  let demoHubPort = 47823;
  let refiningSince = 0;
  let demoFirewall = scenario === "settings-firewall" ? "blocked" : "allowed";

  const settingsMock = createMockSettings(scenario, at(today, "10:48"));
  if (scenario === "settings-devices" || scenario === "settings-firewall") {
    const settings = settingsMock.request("/v1/settings/devices", "GET", {}) as DeviceSettings;
    const paired = { paired_at: at(earlier, "12:00"), last_seen: at(today, "10:40"), records: 12, pending_changes: 0 };
    settings.devices.push(
      { ...paired, id: "android-example", platform: "android", name: text("外出用手机", "Travel phone"), role: "view", manage_shared: true },
      { ...paired, id: "mac-example", platform: "mac", name: text("书房电脑", "Study computer"), role: "admin" },
    );
  }

  const response = (body: unknown, status = 200): HubResponse => ({ status, body });

  let deletionPreview: { minutes: number; end: number; members: string; token: string } | undefined;

  function recentDeletion(body: Record<string, unknown>, preview: boolean) {
    const minutes = body.minutes;
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return response(null, 400);
    const end = preview ? Date.now() : Date.parse(String(body.to));
    if (!Number.isFinite(end)) return response(null, 400);
    const start = end - minutes * 60_000;
    const roots = [...records.values()].filter(row => {
      const time = Date.parse(row.t_start);
      return row.source !== "manual.correction" && time <= end && (time >= start || (row.t_end && Date.parse(row.t_end) > start));
    });
    const ids = roots.flatMap(row => [row.id, ...(row.corrections ?? []).map(c => c.id)]).sort();
    const members = JSON.stringify(ids);
    if (preview) {
      deletionPreview = { minutes, end, members, token: crypto.randomUUID() };
      return response({ minutes, from: new Date(start).toISOString(), to: new Date(end).toISOString(), count: ids.length, selection: deletionPreview.token });
    }
    if (!deletionPreview || body.selection !== deletionPreview.token || deletionPreview.minutes !== minutes ||
        deletionPreview.end !== end || deletionPreview.members !== members) return response(null, 409);
    deletionPreview = undefined;
    roots.forEach(row => removeRecord(row.id));
    return response({ deleted: ids.length });
  }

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

    if (scenario === "tray-empty" && (path === "/v1/records" || path === "/v1/pending" || /^\/v1\/days\/\d/.test(path))) {
      return path === "/v1/records" ? response({ records: [], next_cursor: null })
        : path === "/v1/pending" ? response({ pending: [] }) : response(null, 404);
    }

    if (method === "POST" && (path === "/v1/privacy/forget/preview" || path === "/v1/privacy/forget")) {
      return recentDeletion(body, path.endsWith("/preview"));
    }
    if (method === "POST" && parts[2] === "days" && parts[4] === "segments" && parts[6] === "exclude") {
      return response({ error: "background_unavailable" }, 503);
    }

    const settingsResponse = settingsMock.request(path, method, body);
    if (settingsResponse !== undefined) return response(settingsResponse, path === "/v1/distill/requests" && method === "POST" ? 202 : 200);
    if (path === "/v1/projects") return response({ projects });
    if (parts[2] === "projects" && parts[4] === "context") {
      const matching = scenario !== "empty-views" && id === "seed-library" && projects.some(project => project.id === id);
      const open = facts.filter(fact => fact.kind === "open" && !fact.invalid_at && !fact.superseded_by).slice(-2).reverse().map(fact => fact.text);
      return response({ threads: matching ? tasks.filter(task => task.project_id === id && task.status === "active").map(task => ({ ...task, open })) : [] });
    }
    if (parts[2] === "projects" && parts[4] === "pending-evidence") {
      return parts[5] ? response(null, 404) : response({ records: [] });
    }
    if (parts[2] === "projects" && id && method === "GET") {
      const project = projects.find(project => project.id === id);
      return project ? response(project) : response(null, 404);
    }
    if (path === "/v1/threads") {
      const matching = tasks.filter(task => (!query.status || query.status === task.status) && (!query.project || query.project === task.project_id));
      const start = query.cursor ? Number(query.cursor) : 0;
      const limit = Number(query.limit ?? 50);
      return response({ threads: matching.slice(start, start + limit), next_cursor: start + limit < matching.length ? String(start + limit) : null });
    }
    if (parts[2] === "threads" && id) {
      const task = tasks.find(task => task.id === id);
      if (!task) return response(null, 404);
      if (method === "PATCH") {
        if (body.status !== "active" && body.status !== "done" && body.status !== "abandoned") return response(null, 400);
        task.status = body.status;
        return response(task);
      }
      if (query.level !== "detail" && query.level !== "evidence") return response(task);
      const taskFacts = facts.filter(fact => fact.thread_id === id);
      const detail = id === taskId ? {
        goal: text("在图书馆组织春季换种活动。", "Organize the spring seed exchange at the library."),
        progress: text("登记表和种子包装标签已准备好。", "The check-in form and packet labels are ready."),
      } : null;
      const taskDetail: TaskDetail = {
        ...task, detail, facts: taskFacts,
        project_id: projects.some(project => project.id === task.project_id) ? task.project_id : null,
      };
      if (query.level !== "evidence") return response(taskDetail);
      const recordIds = new Set(taskFacts.flatMap(fact => fact.evidence));
      for (const day of days.values()) {
        for (const item of day.detail?.items ?? []) {
          if (item.thread_id === id) for (const recordId of item.record_ids ?? []) recordIds.add(recordId);
        }
      }
      const evidence = [...recordIds].flatMap(recordId => {
        const row = records.get(recordId);
        return row ? [{ id: row.id, source: row.source, title: row.title, t_start: row.t_start }] : [];
      });
      return response({ ...taskDetail, records: evidence });
    }
    if (parts[2] === "facts" && method === "POST") {
      const fact = facts.find(fact => fact.id === (id || body.supersedes));
      if (!fact) return response(null, 404);
      if (parts[4] === "detach") {
        for (const day of days.values()) for (const item of day.detail?.items ?? []) {
          if (item.thread_id === fact.thread_id && item.record_ids?.some(id => fact.evidence.includes(id))) item.thread_id = null;
        }
        fact.invalid_at = new Date().toISOString();
        return response({ detached: true });
      }
      const replacement: Fact = { ...fact, id: `corrected-${facts.length}`, origin: "user", text: String(body.text) };
      fact.superseded_by = replacement.id;
      facts.push(replacement);
      return response(replacement);
    }
    if (path === "/v1/timeline") {
      const matched = [...days.values()].sort((a, b) => b.date.localeCompare(a.date))
        .filter(day => !query.before || day.date < query.before).flatMap(day => {
          const items = (day.detail?.items ?? []).filter(item => {
            if (query.project_id) return item.project_id === query.project_id;
            if (query.thread_id) return item.thread_id === query.thread_id;
            return query.q && allKeywords(query.q, item.title + "\n" + (item.description ?? ""));
          }).sort((a, b) => b.t_start.localeCompare(a.t_start));
          return items.length ? [{ date: day.date, items }] : [];
        });
      return response({ days: matched.slice(0, 15), next_cursor: matched.length > 15 ? matched[14].date : null });
    }
    if (parts[2] === "timeline" && parts[3] === "record") {
      const row = records.get(parts[4]);
      if (!row) return response(null, 404);
      const date = toDayKey(new Date(row.t_start));
      const segment = days.get(date)?.detail?.items?.find(item => item.record_ids?.includes(row.id));
      return response({ date, segment_id: segment?.id ?? null, thread_id: segment?.thread_id ?? null });
    }
    if (path === "/v1/history/segments") return response(historyGroups(query));
    if (parts[2] === "projects" && method === "PATCH") {
      const project = projects.find(project => project.id === id);
      if (!project) return response(null, 404);
      project.name = String(body.name);
      project.confirmed = true;
      return response(project);
    }
    if (parts[2] === "projects" && parts[4] === "merge" && method === "POST") {
      const target = projects.find(project => project.id === body.target && project.id !== id);
      if (!target || !projects.some(project => project.id === id)) return response(null, 400);
      for (const task of tasks) if (task.project_id === id) task.project_id = target.id;
      for (const day of days.values()) for (const item of day.detail?.items ?? []) {
        if (item.project_id === id) item.project_id = target.id;
      }
      removeProject(id);
      return response(target);
    }
    if (parts[2] === "projects" && method === "DELETE") {
      removeProject(id);
      return response({ removed: true });
    }
    if (path === "/v1/speakers") return response({ speakers: [
      { id: "speaker-a", label: "说话人 A", name: null, is_me: false, confirmed: false, conversations: 3, seconds: 187 },
      { id: "speaker-b", label: "说话人 B", name: null, is_me: false, confirmed: false, conversations: 2, seconds: 64 },
      { id: "speaker-c", label: "说话人 C", name: text("林老师", "Ms. Lin"), is_me: false, confirmed: true, conversations: 4, seconds: 410 },
    ] });
    if (parts[2] === "conversations" && id) {
      const detail = conversationDetail(id);
      return detail ? response(detail) : response(null, 404);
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
    if (path === "/v1/records/sources") return response({ sources: [...new Set(listRecords(query).map(row => row.source))] });
    if (parts[2] === "records" && id) {
      if (!records.has(id)) return response(null, 404);
      if (parts.length === 5 && parts[4] === "agent-reads" && method === "GET") {
        return response({ reads: [], next_cursor: null });
      }
      if (parts.length !== 4) return response(null, 404);
      if (method === "DELETE") {
        removeRecord(id);
        return response({ deleted: true });
      }
      return response(records.get(id));
    }
    if (path === "/v1/records") {
      if (method === "POST" && body.source === "manual.correction") {
        const { expected_version_id, ...draft } = body as RecordCorrection;
        const original = records.get(draft.corrects);
        if (!original) return response({ accepted: 0, duplicates: 0, rejected: [{ index: 0 }] });
        if (original.corrections?.some(correction => correction.id === draft.id)) {
          return response({ accepted: 0, duplicates: 1, rejected: [] });
        }
        if (expected_version_id && (original.corrections?.at(-1)?.id ?? original.id) !== expected_version_id) {
          return response({ error: "Record changed" }, 409);
        }
        const correction: HistoryRecord = { ...draft, source: "manual.correction", device: "win-mock", capture: { method: "manual" } };
        records.set(original.id, { ...original, corrections: [...(original.corrections ?? []), correction] });
        return response({ accepted: 1, duplicates: 0, rejected: [] });
      }
      const matches = listRecords(query);
      const offset = Number(query.cursor ?? 0);
      const end = offset + Number(query.limit ?? 50);
      return response({
        records: matches.slice(offset, end).map(row => query.body === "1" ? row : { ...row, body: undefined }),
        next_cursor: end < matches.length ? String(end) : null,
      });
    }
    return response(null, 404);
  }

  async function demoAsk() {
    const search = { q: "断点续传", source: "codex.session", body: "1", limit: "1" };
    const reply = request({ path: "/v1/records", query: search });
    const row = (reply?.body as { records?: HistoryRecord[] } | undefined)?.records?.[0];
    if (!row) return response({ status: "not_found", queries: [{ keywords: "断点续传" }] });
    const quote = row.body.split(/\n\n/).slice(0, 2).join(" ");
    return response({ status: "answered", queries: [], sentences: [
      { text: text("离线地图已经支持断点续传。", "Offline map downloads can now resume after a dropped connection."), cites: [1] },
      { text: text(`原话是“${quote}”`, `The record says “${quote}”`), cites: [1] },
    ], evidence: [{ n: 1, record_id: row.id, version_id: row.id, quote, title: row.title, source: row.source, t_start: row.t_start }] });
  }

  /** A short synthetic clip (three tone bursts) as a 16 kHz mono WAV, base64. */
  function sampleWav(id: string): string {
    const rate = 16_000, seconds = 2.4, count = Math.floor(rate * seconds);
    const bytes = new Uint8Array(44 + count * 2);
    const view = new DataView(bytes.buffer);
    const write = (offset: number, value: string) => [...value].forEach((char, index) => { bytes[offset + index] = char.charCodeAt(0); });
    write(0, "RIFF"); view.setUint32(4, 36 + count * 2, true); write(8, "WAVEfmt "); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true); write(36, "data"); view.setUint32(40, count * 2, true);
    const pitch = id.endsWith("2") ? 220 : 180;
    for (let i = 0; i < count; i++) {
      const t = i / rate, burst = Math.max(0, Math.sin(Math.PI * ((t * 1.25) % 1)));
      view.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * pitch * t) * burst * 0.5 * 32767), true);
    }
    let binary = "";
    bytes.forEach(byte => { binary += String.fromCharCode(byte); });
    return btoa(binary);
  }

  const sourceKeys: Record<Source, keyof StatusSnapshot["settings"]> = { "agent-sessions": "agentSessions", browser: "browser", screen: "screen", ocr: "ocr", audio: "audio", wechat: "wechat" };

  const demoSessions: SessionState = { scanned: true, tools: AGENT_SESSIONS.map(tool => ({
    source: tool.source, enabled: true,
    scan: scenario === "settings-sources" && tool.id === "workbuddy" ? "unavailable"
      : tool.id === "codex" ? "found" : tool.id === "trae" ? "no_transcript" : tool.id === "t3-code" ? "waiting" : null,
  })) };
  let demoWorkBuddySaved: string | undefined;
  const demoExclusions: ScreenExclusions = {
    active: [{ kind: "site", value: "private.example", since: 1 }], recentApps: ["notepad.exe", "msedge.exe"],
  };

  function mockCommand(name: string, args: Record<string, unknown> = {}): unknown {
    if (name === "wechat_import_next" || name === "wechat_import_action") {
      return scenario === "wechat-import" ? demoImport(args.action as ImportAction | undefined) : null;
    }
    switch (name) {
      case "share_text": throw new Error("cannot_share_text");
      case "reveal_task_path": return false;
      case "calendar_week_start": return 1;
      case "diagnostic_button": return;
      case "note_page_reload": return;
      case "diagnostic_report_context": return { version: "0.4.0", system: { platform: "Windows", build: 26100 }, buttons: ["retry"], incomplete: true };
      case "session_tools": return structuredClone(demoSessions);
      case "import_recent_session": {
        const tool = demoSessions.tools.find(tool => tool.source === args.source);
        if (!tool?.enabled || !snapshot.settings.agentSessions || snapshot.paused) throw "source_inactive";
        if (scenario === "settings-sources" && tool.source === "workbuddy.session") {
          const id = "demo-kite-session";
          const exists = records.has(id);
          if (!exists) {
            const row = record(shiftDay(today, -1), id, tool.source, text("核对纸鸢样机的清单", "Check the kite prototype list"),
              text("[我] 帮我核对纸鸢样机的装箱清单。\n\n[AI] 还缺一根横杆。\n\n[我] 加上备用的那根。\n\n[AI] 清单已更新，一共两根横杆。",
                "[我] Check the kite prototype packing list.\n\n[AI] One crossbar is missing.\n\n[我] Add the spare.\n\n[AI] The list now includes two crossbars."),
              "10:01", "10:05", "workbuddy");
            const first = Date.parse(row.t_start);
            const hour = Math.floor(first / 3_600_000) * 3_600_000;
            row.source_ref = "demo-kite#" + new Date(hour).toISOString();
            row.context!.extra = { session_turn_ms: [0, 1, 3, 4].map(m => first - hour + m * 60_000).join(",") };
            demoWorkBuddySaved = new Date().toISOString();
          }
          tool.scan = "found";
          const result = { accepted: exists ? 0 : 1, duplicates: exists ? 1 : 0, failed: false, skippedLines: false, scan: tool.scan };
          return new Promise(resolve => setTimeout(() => resolve(result), 420));
        }
        return { accepted: 0, duplicates: 0, failed: false, skippedLines: false, scan: tool.scan };
      }
      case "set_session_tool_enabled": {
        const tool = demoSessions.tools.find(tool => tool.source === args.source);
        if (tool) tool.enabled = Boolean(args.enabled);
        return structuredClone(demoSessions);
      }
      case "screen_exclusions": return structuredClone(demoExclusions);
      case "set_screen_exclusion": {
        const kind = args.kind === "site" ? "site" : "app";
        const value = String(args.value).trim().toLowerCase();
        demoExclusions.active = demoExclusions.active?.filter(rule => rule.kind !== kind || rule.value !== value) ?? [];
        if (args.excluded) demoExclusions.active.push({ kind, value, since: Date.now() });
        return structuredClone(demoExclusions);
      }
      case "pick_exclusion_app": return "sketch.exe";
      case "get_status":
        if (snapshot.pausedUntil && Date.parse(snapshot.pausedUntil) <= Date.now()) {
          snapshot = { ...snapshot, paused: false, pausedUntil: null };
        }
        return structuredClone({ ...snapshot,
          ...(scenario === "tray-paused" && { paused: true, pausedUntil: new Date(Date.now() + 3_600_000).toISOString() }),
          sourceDevice: snapshot.sourceDevice });
      case "settings_finish_initial_history_choice":
        snapshot = { ...snapshot, paused: false, initialHistoryChoice: false };
        return structuredClone(snapshot);
      case "set_recording_pause": {
        if (args.action === "retry_save") return structuredClone(snapshot);
        const now = new Date();
        const until = args.action === "tomorrow" ? new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
          : args.action === "hour" ? new Date(now.getTime() + 3_600_000) : null;
        snapshot = { ...snapshot, paused: Boolean(until), pausedUntil: until?.toISOString() ?? null };
        return structuredClone(snapshot);
      }
      case "set_source_enabled": {
        const key = sourceKeys[args.source as Source];
        snapshot = { ...snapshot, settings: { ...snapshot.settings, [key]: Boolean(args.enabled) } };
        if (key === "wechat" && args.enabled) {
          snapshot.settings.wechatAdded = true;
          snapshot.wechat = { lastRunAt: at(today, "10:48"), added: 2, chat: "纸鸢样机小组" };
        }
        if (key === "audio") snapshot.audio = { ...snapshot.audio, state: args.enabled ? "recording" : "off" };
        return structuredClone(snapshot);
      }
      case "sync_plugins_now":
      case "open_logs_folder":
      case "open_data_folder": case "prepare_backend_again": return undefined;
      case "catch_up_today":
      case "app_icon": return null;
      case "update_notice": return scenario === "update" ? { version: "0.1.1" } : null;
      case "settings_run_source": {
        const key = sourceKeys[args.source as Source];
        const time = new Date().toISOString();
        if (key === "screen") snapshot.screen.lastRunAt = time;
        else if (key === "agentSessions" || key === "browser") snapshot[key] = { running: false, lastRunAt: time, accepted: 3 };
        return structuredClone(snapshot);
      }
      case "settings_sync_all": return { snapshot: structuredClone(snapshot), receipt: { accepted: 4, failed: [], finished_at: new Date().toISOString() } };
      case "settings_import_history": return { accepted: 12, failed: ["browser"], finished_at: new Date().toISOString() };
      case "settings_local_usage": return { total: 460000000, groups: { models: 300000000, history: 90000000, audio: 70000000 } };
      case "settings_idle_models": return [];
      case "settings_local_space": return { bytes: 0, freedBytes: 0, incomplete: false };
      case "skip_update":
      case "install_update": return undefined;
      case "check_update": return { configured: true, currentVersion: "0.1.0", available: scenario === "update", version: scenario === "update" ? "0.1.1" : null };
      case "audio_microphones": return {
        setting: microphone, listed: true,
        devices: [
          { id: "mic-array", name: "Array Microphone", bluetooth: false, built_in: true },
          { id: "headset", name: "Headset (Hands-Free)", bluetooth: true, built_in: false },
        ],
      };
      case "audio_set_microphone": microphone = String(args.setting); return undefined;
      case "agent_open_installer":
      case "audio_open_microphone_settings":
      case "screen_text_open_language_settings": return undefined;
      case "audio_recovery_day": return { scope: "", recordings: [] };
      case "audio_refinement_options": return {
        scope: "local", availableRoots: scenario === "conversation" ? args.roots : [],
        qualities: scenario === "conversation" ? [{ quality: "precise", installed: true }, { quality: "high", installed: false }] : [],
      };
      case "audio_refinement_start": refiningSince = Date.now(); return "demo";
      case "audio_refinement_state": return { phase: Date.now() - refiningSince < 4000 ? "transcribing" : "partial", error: null };
      case "audio_voice_sample": return { mime: "audio/wav", data: sampleWav(String(args.id)) };
      case "audio_voice_resolved": return undefined;
      case "refresh_device_discovery": return undefined;
      case "device_firewall": return demoFirewall;
      case "allow_device_port": demoFirewall = "allowed"; return demoFirewall;
      case "waiting_records": return scenario === "settings-linked" || remoteScenario ? 3 : 0;
      case "offline_hub_port": return { port: demoHubPort, locked: false };
      case "set_offline_hub_port": demoHubPort = Number(args.port); return undefined;
      case "remote_state": return structuredClone(snapshot.remote);
      case "remote_parse_invite": return {
        hub_id: "hub-sample02", hub_name: "Example Mac", hub_pk: "mock-pk",
        addrs: ["http://192.168.1.50:47824"], expires_at: new Date(Date.now() + 300_000).toISOString(),
        role: "admin", has_relay: false,
      };
      case "remote_check_connection": return {
        hub_id: "hub-sample02", hub_name: "Example Mac", device_id: "win-sample09",
        role: "admin", channel: { direct: { origin: "http://192.168.1.50:47824" } }, repairing: Boolean(args.repairing),
      };
      case "remote_reconnect_retained":
        if (!args.manualAddr) throw "unreachable";
        return {
          hub_id: "hub-sample02", hub_name: text("书房电脑", "Study computer"), device_id: "win-sample09",
          role: "admin", channel: { direct: { origin: args.manualAddr } }, repairing: false,
        };
      case "remote_dismiss_unfinished_pairing":
        snapshot.remote!.unfinished_pairing = false;
        return structuredClone(snapshot.remote);
      case "remote_cancel_pending": return undefined;
      case "remote_return_preview": return { empty: scenario === "rb-empty", pending: 3 };
      case "remote_switch_preview": return {
        total: 42, private_count: 3, backup_path: "C:\\Example\\Tacit\\data",
        paired_devices: ["rb-local", "rb-retained"].includes(scenario) ? [{ id: "android-example", name: text("外出用手机", "Travel phone"), platform: "android" }] : [],
      };
      case "remote_commit_switch":
      case "remote_reauthenticate":
      case "remote_pause_import":
      case "remote_resume_import":
      case "remote_cancel_return":
      case "remote_recover_switch":
      case "remote_import_issue":
      case "remote_switch_back":
      case "remote_delete_backup":
        return structuredClone(snapshot.remote);
      case "hub_request":
        if (scenario === "segment-delete" && String(args.path).startsWith("/v1/audio/cut/")) {
          return demoSegmentCut(String(args.path), args.body, (id, removed) => {
            const old = records.get(id)!;
            const next = { ...old, id: id + "-remaining", body: old.body.split("\n").filter((_, line) => !removed.includes(line)).join("\n") };
            records.delete(id);
            records.set(next.id, next);
            const item = days.get(today)?.detail?.items?.find(item => item.record_ids?.includes(id));
            if (item) days.get(today)!.detail!.items = days.get(today)!.detail!.items!.map(row =>
              row === item ? activity(item.id, next.title, "", [next]) : row);
          });
        }
        if (scenario === "settings-sources" && args.path === "/v1/status" && (args.query as { source_device?: string })?.source_device) {
          return response({ source_health: { issues: [], session_last_received: {
            "codex.session": at(earlier, "10:45"), ...(demoWorkBuddySaved && records.has("demo-kite-session") && { "workbuddy.session": demoWorkBuddySaved }),
          } } });
        }
        if (remoteScenario && args.path === "/v1/status") return response({
          records: { total: 120 }, timezone: { current: "Europe/London", warning: "fixture" },
          distill: {
            config_error: null, last_ok_at: scenario === "rb-waiting" ? null : at(today, "10:48"),
            ...(scenario === "rb-failure" && { last_error: { at: at(today, "11:00"), tier: "minute", error: "quota", recovered: false } }),
          },
        });
        if (scenario === "settings-devices" && args.path === "/v1/settings/devices/pairing" && args.method === "POST") {
          const body = args.body as { role: string };
          const invite = settingsMock.request(String(args.path), "POST", body) as { uri: string; expires_at: string };
          if (body.role === "view") {
            const devices = settingsMock.request("/v1/settings/devices", "GET", {}) as DeviceSettings;
            invite.expires_at = new Date(Date.now() + 600_000).toISOString();
            devices.pairing = { role: "view", expires_at: invite.expires_at };
          }
          return response(invite);
        }
        if (args.path === "/v1/settings/hub") {
          if (args.method === "PUT") { demoHubPort = Number((args.body as { port: number }).port); return response({ port: demoHubPort, restarting: true }); }
          return response({ port: demoHubPort, locked: false });
        }
        if (scenario === "search-partial" && args.path === "/v1/timeline") return response(null, 503);
        if (scenario === "search-answer" && args.path === "/v1/ask") return demoAsk();
        return structuredClone(request(args));
      default: return structuredClone(settingsMock.command(name, args));
    }
  }

  return mockCommand;
}
