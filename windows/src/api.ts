import type { MarkFilter, MarkPage, QuoteMark, QuoteSelection } from "./quoteMarks";
import type { ExtensionRequest, ExtensionResponse } from "./extensionTypes";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AgentState, CheckedTarget, ConversationDetail, MicrophoneChoices, ParsedInvitation, RemoteBackendSnapshot, SecurityEvent, Speaker, DayView, DistillRequest, Fact, HistoryGroups, HistoryRecord, RecordPage, RecordSummary, Pending, Project, Source, StatusSnapshot, SwitchPreview, TaskDetail, TaskEvidence, TaskSummary, TimelinePage } from "./backendTypes";
import type { AgentSettings, DeviceInvitation, DeviceRole, DeviceSettings, GeneralSettings, KeyProvider, LanguagePreference, LocalSettings, ModelConfig, ModelSettings, ModelTest, ModelTiers, RecordingPauseAction, RelaySettings, RelayTestResult, ServiceStatus, Tier, TimelineSettings } from "./settingsTypes";
import type { Lang } from "./i18n";
import { localDay, localDayBounds, shiftDay, toDayKey } from "./dates";
import { updateCheck, type RawUpdateCheck } from "./updateCheck";
import type { RecordSearchSnippet } from "../../packages/record/search-snippet";
import type { RecordV1 } from "../../packages/record/index";
import type { DecisionHistory, DecisionHistoryOriginalPage, ProjectEvidence, RecordAgentReadPage, RecordQuote } from "./backendTypes";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Query = Record<string, string>;
export interface HubResponse { status: number; body: unknown }
export interface RecentDeletionPreview { minutes: number; from: string; to: string; count: number; selection: string }
export type LocalSpaceKind = "viewerCache" | "originalAudio";
export interface AudioSelection { scope: string; files: string[] }
export interface RecoveryClip {
  segment: { file: string; track: "mic" | "sys"; t_start: string; t_end: string; dbfs: number };
  fingerprint: string;
}
export interface RecoverySelection { id: string; start: string; version: string; clips: RecoveryClip[] }
export interface RecoverableRecording extends RecoverySelection { end: string; reason: "skipped" | "failed" }
export interface RecoveryDay { scope: string; recordings: RecoverableRecording[] }
export interface LocalSpace { bytes: number; freedBytes: number; incomplete: boolean; selection?: AudioSelection }
export type HistoryBackupKeyFormat = "database" | "sealed";
export type HistoryBackupVerification = { status: "ok"; count: number; first: string | null; last: string | null }
  | { status: "live_database" | "incomplete" | "not_history" | "missing_secrets" | "invalid_key" | "wrong_key" | "root_or_secrets" | "unreadable" | "unavailable" };
export type IncrementalBackupState = {
  path: string; last?: { created_at: string; records: number }; error?: string;
};
export type BackupPoint = { id: string | null; created_at: string; sealed: boolean };
export type BackupCreateResult = { path: string; records: number; created_at: string };
// The bridge fills in the local or paired Windows device identity.
export type RecordCorrection = Pick<RecordV1, "id" | "t_start" | "title" | "body" | "sensitivity"> & { corrects: string };
export const native = isTauri();
const mock = () => import("./mock");
const entry = (base: string, id: string) => base + "/" + encodeURIComponent(id);

export class RequestError extends Error {
  constructor(readonly status: number) {
    super("Backend request failed");
  }
}

async function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  return native ? invoke<T>(name, args) : (await mock()).mockCommand(name, args) as T;
}

export async function hubRequest<T>(
  path: string, { method = "GET", query, body, missing }: {
    method?: Method; query?: Query; body?: unknown; missing?: null;
  } = {},
): Promise<T> {
  let response: HubResponse;
  try {
    response = await command<HubResponse>("hub_request", { method, path, query, body });
  } catch {
    throw new RequestError(0);
  }
  if (response.status === 404 && missing === null) return null as T;
  if (response.status < 200 || response.status >= 300) throw new RequestError(response.status);
  return response.body as T;
}

type AuditTarget = { kind: "task" | "project" | "record"; title: string; id: string };

export async function auditTarget(id: string, signal: AbortSignal): Promise<AuditTarget | null> {
  const task = await hubRequest<{ title: string } | null>(entry("/v1/threads", id), { missing: null });
  signal.throwIfAborted();
  if (task) return { kind: "task", title: task.title, id };
  const project = await hubRequest<{ name: string } | null>(entry("/v1/projects", id), { missing: null });
  signal.throwIfAborted();
  if (project) return { kind: "project", title: project.name, id };
  const record = await hubRequest<{ title: string } | null>(entry("/v1/records", id), { missing: null });
  return record ? { kind: "record", title: record.title, id } : null;
}

export const api = {
  status: () => command<StatusSnapshot>("get_status"),
  onStatus: (apply: (snapshot: StatusSnapshot) => void) => native
    ? listen<StatusSnapshot>("status-changed", event => apply(event.payload))
    : Promise.resolve(() => {}),
  setRecordingPause: (action: RecordingPauseAction) => command<StatusSnapshot>("set_recording_pause", { action }),
  source: (source: Source, enabled: boolean) => command<StatusSnapshot>("set_source_enabled", { source, enabled }),
  sync: () => command<void>("sync_plugins_now"),
  logs: () => command<void>("open_logs_folder"),
  localSettings: () => command<LocalSettings>("settings_local"),
  setLanguage: (language: LanguagePreference) => command<void>("settings_language", { language }),
  autostart: () => command<boolean>("autostart_is_enabled"),
  setAutostart: (enabled: boolean) => command<void>("autostart_set", { enabled }),
  checkUpdate: () => updateCheck(() => command<RawUpdateCheck>("check_update")),
  microphones: () => command<MicrophoneChoices>("audio_microphones"),
  setMicrophone: (setting: string) => command<void>("audio_set_microphone", { setting }),
  openMicrophoneSettings: () => command<void>("audio_open_microphone_settings"),
  openLanguageSettings: () => command<void>("screen_text_open_language_settings"),
  audioRetention: async () => (await hubRequest<{ retention_days: number }>("/v1/audio/settings")).retention_days,
  setAudioRetention: (days: number) => hubRequest<{ retention_days: number }>("/v1/audio/settings", { method: "PUT", body: { retention_days: days } }),
  voiceSample: (id: string) => command<{ mime: string; data: string }>("audio_voice_sample", { id }),
  voiceResolved: () => command<void>("audio_voice_resolved"),
  recoveryDay: (day: string) => command<RecoveryDay>("audio_recovery_day", {
    from: localDay(day).toISOString(), to: localDay(shiftDay(day, 1)).toISOString(),
  }),
  playRecovery: (scope: string, selection: RecoverySelection) =>
    command<{ mime: string; data: string }>("audio_recovery_play", { scope, selection }),
  retryRecovery: (scope: string, selection: RecoverySelection) =>
    command<void>("audio_recovery_retry", { scope, selection }),
  speakers: async () => (await hubRequest<{ speakers: Speaker[] }>("/v1/speakers")).speakers,
  conversation: (recordId: string) => hubRequest<ConversationDetail | null>(entry("/v1/conversations", recordId), { missing: null }),
  purgeAudio: () => hubRequest("/v1/audio/purge", { method: "POST" }),
  runSource: (source: Source) => command<StatusSnapshot>("settings_run_source", { source }),
  pickExtensionPath: (directory: boolean) => command<string | null>("extension_pick_path", { directory }),
  manageExtension: (request: ExtensionRequest) => command<ExtensionResponse>("extension_manage", { request }),
  runExtension: (id: string) => command<StatusSnapshot>("extension_run", { id }),
  syncAll: () => command<StatusSnapshot>("settings_sync_all"),
  importHistory: (range: "recent" | "all") => command<void>("settings_import_history", { range }),
  diagnostics: () => command<Record<string, unknown>>("settings_diagnostic"),
  localSpace: (kind: LocalSpaceKind, reclaim = false, selection?: AudioSelection) =>
    command<LocalSpace>("settings_local_space", { kind, reclaim, selection }),
  exportKeys: () => command<string>("settings_export_keys"),
  pickBackupDestination: () => command<string | null>("settings_pick_backup_destination"),
  createBackup: (parent: string) => command<BackupCreateResult>("settings_create_backup", { parent }),
  finishInitialHistoryChoice: () => command<StatusSnapshot>("settings_finish_initial_history_choice"),
  incrementalBackupStatus: () => command<IncrementalBackupState | null>("settings_incremental_backup_status"),
  saveIncrementalBackup: (parent?: string) =>
    command<IncrementalBackupState>("settings_save_incremental_backup", { parent: parent ?? null }),
  listBackupPoints: (folder: string) => command<BackupPoint[]>("settings_list_backup_points", { folder }),
  restoreLocalBackup: (request: { folder: string; point: string | null; format: HistoryBackupKeyFormat; secret: string }) =>
    command<{ database: { records: number } }>("settings_restore_local_backup", { request }),
  pickHistoryBackup: () => command<string | null>("settings_pick_history_backup"),
  verifyHistoryBackup: (request: { file: string; format: HistoryBackupKeyFormat; secret: string }) =>
    command<HistoryBackupVerification>("settings_verify_history_backup", { request }),
  openStatus: (section?: "usage") => command<void>("settings_open_status", { section }),
  serviceStatus: () => hubRequest<ServiceStatus>("/v1/status"),
  hubTimeZone: async () => (await api.serviceStatus()).timezone?.current,
  models: () => hubRequest<ModelSettings>("/v1/settings/models"),
  saveModels: (tiers: ModelTiers) => hubRequest<ModelSettings>("/v1/settings/models", { method: "PUT", body: { tiers } }),
  testModel: (tier: Tier, config: ModelConfig, language: Lang) => command<ModelTest>("settings_test_model", { body: { tier, config }, language }),
  saveKey: (provider: KeyProvider, key: string) => hubRequest(entry("/v1/settings/keys", provider), { method: "PUT", body: { key } }),
  deleteKey: (provider: KeyProvider) => hubRequest(entry("/v1/settings/keys", provider), { method: "DELETE" }),
  generalSettings: () => hubRequest<GeneralSettings>("/v1/settings/general"),
  saveGeneral: (body: Partial<TimelineSettings & { language: Lang }>) => hubRequest<GeneralSettings>("/v1/settings/general", { method: "PUT", body }),
  agentSettings: () => hubRequest<AgentSettings>("/v1/settings/agents"),
  setAgent: (id: string, connected: boolean) => hubRequest<Pick<AgentSettings, "tools"> & { note?: string }>(
    entry("/v1/settings/agents", id), { method: "PUT", body: { connected } },
  ),
  requestSummary: (body: { kind: "round" } | { kind: "backfill"; from: string; to: string }) =>
    hubRequest<DistillRequest>("/v1/distill/requests", { method: "POST", body }),
  icon: (exe: string) => command<string | null>("app_icon", { exe }),
  projects: async () => (await hubRequest<{ projects: Project[] }>("/v1/projects")).projects,
  previewRecentDeletion: (minutes: number, generation: number) => hubRequest<RecentDeletionPreview>("/v1/privacy/forget/preview",
    { method: "POST", query: { backend_generation: String(generation) }, body: { minutes } }),
  forgetRecent: ({ minutes, to, selection }: RecentDeletionPreview, generation: number) => hubRequest<{ deleted: number }>("/v1/privacy/forget",
    { method: "POST", query: { backend_generation: String(generation) }, body: { minutes, to, selection } }),
  projectContext: async (id: string) => (
    await hubRequest<{ threads: TaskSummary[] }>(entry("/v1/projects", id) + "/context")
  ).threads,
  projectEvidence: async (project: string) => (
    await hubRequest<{ records: ProjectEvidence[] }>(entry("/v1/projects", project) + "/pending-evidence")
  ).records,
  projectEvidenceRecord: (project: string, id: string) =>
    hubRequest<HistoryRecord | null>(entry(entry("/v1/projects", project) + "/pending-evidence", id), { missing: null }),
  recordQuote: (id: string, version: string, start: number, end: number, generation: number, project?: string) =>
    hubRequest<RecordQuote>(entry("/v1/records", id) + "/quote", { query: {
      backend_generation: String(generation), version_id: version, start: String(start), end: String(end),
      ...(project ? { project_id: project } : {}),
    } }),
  listQuoteMarks: (filter: MarkFilter, generation: number, cursor?: string) =>
    hubRequest<MarkPage>("/v1/quote-marks", { query: {
      backend_generation: String(generation), ...filter, ...(cursor ? { cursor } : {}),
    } }),
  quoteMark: (id: string, generation: number) =>
    hubRequest<QuoteMark>(entry("/v1/quote-marks", id), { query: { backend_generation: String(generation) } }),
  quoteMarkSelection: ({ record_id, version_id, start, end }: QuoteSelection, generation: number) =>
    hubRequest<{ marked: boolean; can_mark: boolean }>("/v1/quote-marks/selection", { query: {
      backend_generation: String(generation), record_id, version_id, start: String(start), end: String(end),
    } }),
  setQuoteMark: (selection: QuoteSelection, marked: boolean, generation: number) =>
    hubRequest<{ marked: boolean }>("/v1/quote-marks/selection", {
      method: "PUT", query: { backend_generation: String(generation) }, body: { ...selection, marked },
    }),
  recordAgentReads: (id: string, generation: number, cursor?: string) =>
    hubRequest<RecordAgentReadPage>(entry("/v1/records", id) + "/agent-reads", { query: {
      backend_generation: String(generation), ...(cursor ? { cursor } : {}),
    } }),
  removeProject: (id: string) => hubRequest(entry("/v1/projects", id), { method: "DELETE", missing: null }),
  task: (id: string) => hubRequest<TaskSummary>(entry("/v1/threads", id), { query: { level: "brief" } }),
  taskDetail: (id: string) => hubRequest<TaskDetail>(entry("/v1/threads", id), { query: { level: "detail" } }),
  decisionHistoryLinks: async (thread: string) => (
    await hubRequest<{ fact_ids: string[] }>(entry("/v1/threads", thread) + "/decision-history")
  ).fact_ids,
  decisionHistory: async (thread: string, fact: string) => (
    await hubRequest<{ history: DecisionHistory }>(entry(entry("/v1/threads", thread) + "/decision-history", fact))
  ).history,
  decisionHistoryOriginal: async (thread: string, fact: string, record: string, offset: number) => (
    await hubRequest<{ record: DecisionHistoryOriginalPage }>(entry(entry("/v1/threads", thread) + "/decision-history", fact), {
      query: { record_id: record, offset: String(offset) },
    })
  ).record,
  taskEvidence: (id: string) => hubRequest<TaskEvidence>(entry("/v1/threads", id), { query: { level: "evidence" } }),
  correctFact: (fact: Fact, text: string) => hubRequest<Fact>("/v1/facts", {
    method: "POST",
    body: { kind: fact.kind, text, evidence: fact.evidence, supersedes: fact.id, thread_id: fact.thread_id, project_id: fact.project_id },
  }),
  detachFact: (id: string) => hubRequest(entry("/v1/facts", id) + "/detach", { method: "POST" }),
  pending: async () => (await hubRequest<{ pending: Pending[] }>("/v1/pending")).pending,
  resolve: (id: string, action: string, values?: { name?: string; target?: string }) =>
    hubRequest(entry("/v1/pending", id), { method: "POST", body: { action, ...values } }),
  backendStatus: () => hubRequest<ServiceStatus>("/v1/status"),
  requests: async () => (await hubRequest<{ requests: DistillRequest[] }>("/v1/distill/requests")).requests,
  updateNotice: () => command<{ version: string } | null>("update_notice"),
  skipUpdate: () => command<void>("skip_update"),
  installUpdate: () => command<void>("install_update"),
  agents: async () => (await hubRequest<{ tools: AgentState[] }>("/v1/settings/agents")).tools,
  timeline: (filter: { project_id: string } | { thread_id: string } | { q: string }, before?: string | null) =>
    hubRequest<TimelinePage>("/v1/timeline", { query: { ...filter, ...(before ? { before } : {}) } }),
  // The remote wire budget can omit a large body, so keep it optional.
  recordSources: async (bounds: { from: string; to: string }) => (await hubRequest<{ sources: string[] }>("/v1/records/sources", { query: bounds })).sources,
  searchRecords: (q: string, cursor?: string | null, filters?: { from: string; to: string; source?: string }) => hubRequest<RecordPage<RecordSummary & { body?: string; search_snippet?: RecordSearchSnippet }>>("/v1/records", {
    query: { ...(q ? { q } : {}), ...filters, limit: "50", body: "1", ...(cursor ? { cursor } : {}) },
  }),
  timelineLocation: (id: string) => hubRequest<{ date: string; segment_id: string | null }>(entry("/v1/timeline/record", id)),
  day: (date: string, skipMissingSync = false) => hubRequest<DayView | null>(entry("/v1/days", date), {
    missing: null, ...(skipMissingSync && { query: { skip_missing_sync: "1" } }),
  }),
  activeDays: (month: string, timeZone?: string) => hubRequest<{ month: string; dates: string[]; time_zone?: string }>("/v1/days/active", {
    query: timeZone ? { month, time_zone: timeZone } : { month },
  }),
  latestRecordDay: async (from?: string, to?: string) => {
    const query: Query = { limit: "1" };
    if (from) query.from = from;
    if (to) query.to = to;
    const { records } = await hubRequest<{ records: Pick<HistoryRecord, "t_start">[] }>("/v1/records", { query });
    return records.length ? toDayKey(new Date(records[0].t_start)) : null;
  },
  recentRecords: async (date: string, cutoff: string) => {
    const records: HistoryRecord[] = [];
    let cursor: string | null = null;
    do {
      const query: Query = {
        from: new Date(Date.parse(cutoff) + 1).toISOString(),
        to: new Date(localDay(shiftDay(date, 1)).getTime() - 1).toISOString(),
        limit: "200",
      };
      if (cursor) query.cursor = cursor;
      const page = await hubRequest<{ records: HistoryRecord[]; next_cursor: string | null }>("/v1/records", { query });
      records.push(...page.records);
      cursor = page.next_cursor;
    } while (cursor);
    return records;
  },
  dayRecords: async (day: string, signal: AbortSignal) => {
    const query = dayRange(day);
    const records: RecordSummary[] = [];
    let cursor: string | null = null;
    do {
      signal.throwIfAborted();
      const page: RecordPage = await hubRequest<RecordPage>("/v1/records", {
        query: { ...query, limit: "500", ...(cursor ? { cursor } : {}) },
      });
      records.push(...page.records);
      cursor = page.next_cursor;
    } while (cursor);
    return records;
  },
  historyGroups: (day: string) => hubRequest<HistoryGroups>("/v1/history/segments", { query: dayRange(day) }),
  correctRecord: async (correction: RecordCorrection) => {
    const result = await hubRequest<{ accepted: number; duplicates: number; rejected: unknown[] }>("/v1/records", {
      method: "POST",
      body: { ...correction, schema: 1, source: "manual.correction", kind: "event", capture: { method: "manual" } },
    });
    // The Hub can reject a record even when the HTTP request succeeded. A retry may find the same ID already saved.
    if (result?.rejected?.length !== 0 || (result.accepted !== 1 && result.duplicates !== 1)) throw new RequestError(422);
  },
  deleteRecord: (id: string) => hubRequest(entry("/v1/records", id), { method: "DELETE", missing: null }),
  record: (id: string) => hubRequest<HistoryRecord | null>(entry("/v1/records", id), { missing: null }),
  catchUpToday: (canonicalDay: string) => command<DistillRequest | null>("catch_up_today", { canonicalDay }),
  correctSegment: (day: string, id: string, description: string) =>
    hubRequest(entry("/v1/days/" + day + "/segments", id), { method: "PATCH", body: { description } }),
  deleteSegment: (day: string, id: string, recordIds: string[]) =>
    hubRequest(entry("/v1/days/" + day + "/segments", id), { method: "DELETE", body: { record_ids: recordIds } }),
  excludeSegment: async (day: string, id: string, start: string, recordIds: string[], generation: number) => {
    const receipt = await hubRequest<{ excluded: number }>(entry("/v1/days/" + day + "/segments", id) + "/exclude", {
      method: "POST", body: { t_start: start, record_ids: recordIds }, query: { backend_generation: String(generation) },
    });
    if (!Number.isInteger(receipt?.excluded) || receipt.excluded < 1) throw new RequestError(0);
  },
  // Interconnection: remote backend, relay mailbox, paired devices, security events.
  remoteState: () => command<RemoteBackendSnapshot>("remote_state"),
  remoteParseInvite: (uri: string) => command<ParsedInvitation>("remote_parse_invite", { uri }),
  remoteCheckConnection: (uri: string, manualAddr?: string, repairing?: boolean) =>
    command<CheckedTarget>("remote_check_connection", { uri, manualAddr: manualAddr || null, repairing: Boolean(repairing) }),
  remoteCancelPending: () => command<void>("remote_cancel_pending"),
  remoteSwitchPreview: () => command<SwitchPreview>("remote_switch_preview"),
  remoteCommitSwitch: () => command<RemoteBackendSnapshot>("remote_commit_switch"),
  remoteReconnectRetained: (hubId: string) => command<RemoteBackendSnapshot>("remote_reconnect_retained", { hubId }),
  remoteReauthenticate: (manualAddr?: string) => command<RemoteBackendSnapshot>("remote_reauthenticate", { manualAddr: manualAddr || null }),
  remotePauseImport: () => command<RemoteBackendSnapshot>("remote_pause_import"),
  remoteResumeImport: () => command<RemoteBackendSnapshot>("remote_resume_import"),
  remoteSwitchBack: () => command<RemoteBackendSnapshot>("remote_switch_back"),
  remoteDeleteBackup: () => command<RemoteBackendSnapshot>("remote_delete_backup"),
  relaySettings: () => hubRequest<RelaySettings>("/v1/settings/relay"),
  saveRelay: (body: { mode: "off" } | { mode: "custom"; url: string; code?: string }) =>
    hubRequest<RelaySettings>("/v1/settings/relay", { method: "PUT", body }),
  testRelay: (url: string) => hubRequest<RelayTestResult>("/v1/settings/relay/test", { method: "POST", body: { url } }),
  deviceSettings: () => hubRequest<DeviceSettings>("/v1/settings/devices"),
  createDevicePairing: (role: "view" | "admin") =>
    hubRequest<DeviceInvitation>("/v1/settings/devices/pairing", { method: "POST", body: { role } }),
  cancelDevicePairing: () => hubRequest<{ ok: boolean }>("/v1/settings/devices/pairing", { method: "DELETE" }),
  updateDeviceRole: (id: string, role: DeviceRole) =>
    hubRequest<unknown>(entry("/v1/settings/devices", id) + "/role", { method: "PUT", body: { role } }),
  removeDevice: (id: string) => hubRequest<unknown>(entry("/v1/settings/devices", id), { method: "DELETE" }),
  securityEvents: async () => (await hubRequest<{ events: SecurityEvent[] }>("/v1/settings/security-events")).events,
  ackSecurityEvent: (id: string) => hubRequest<{ acknowledged: boolean }>(entry("/v1/settings/security-events", id) + "/ack", { method: "POST" }),
};

function dayRange(day: string): Query {
  const [start, end] = localDayBounds(day);
  return {
    from: new Date(start).toISOString(),
    to: new Date(end - 1).toISOString(),
  };
}
