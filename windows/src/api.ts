import type { ImportAction, ImportView } from "./wechat-import/types";
import type { ExclusionKind, ScreenExclusions, SessionImportReceipt, SessionState, SourceHealth } from "./settings/SourceTypes";
import type { SearchHit } from "./search/snippet";
import type { AskInput, AskReply } from "./search/askTypes";
import type { MarkFilter, MarkPage, QuoteMark, QuoteSelection } from "./search/quoteMarks";
import type { ExtensionRequest, ExtensionResponse } from "./extensionTypes";
import { invoke, listen, onMac, registerAsk } from "./bridge";
import type { AgentState, AuditRead, CheckedTarget, ConversationDetail, MicrophoneChoices, ParsedInvitation, RemoteBackendSnapshot, SecurityEvent, Speaker, DayView, DistillRequest, Fact, HistoryGroups, HistoryRecord, RecordPage, RecordSummary, Pending, Project, Source, StatusSnapshot, SwitchPreview, TaskDetail, TaskEvidence, TaskStatus, TaskSummary, TimelinePage } from "./backendTypes";
import type { AgentInstaller, AgentSettings, DeviceInvitation, DeviceRole, DeviceSettings, GeneralSettings, KeyProvider, LanguagePreference, LocalSettings, ModelConfig, ModelSettings, ModelTest, ModelTask, ModelTiers, RecordingPauseAction, RelaySettings, RelayTestResult, ServiceStatus, Tier, TimelineSettings } from "./settingsTypes";
import type { DiagnosticButton, ReportContext } from "./report/share";
import type { Lang } from "./i18n";
import { localDay, localDayBounds, shiftDay, toDayKey } from "./dates";
import type { NoteRecord } from "./timeline/note";
import type { SegmentTarget } from "./timeline/segmentTarget";
import type { Quality } from "./transcriptionQuality";
import { updateCheck, type RawUpdateCheck } from "./updateCheck";
import type { DecisionHistory, DecisionHistoryOriginalPage, ProjectEvidence, RecordAgentReadPage, RecordQuote } from "./backendTypes";

import type { CutCommit, CutPreviewReply, CutRequest, CutStatusReply } from "./segment-delete/model";
import { cutResourceEpoch } from "./segment-delete/withdrawal";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Query = Record<string, string>;
export interface HubResponse { status: number; body: unknown }
export interface RecentDeletionPreview { minutes: number; from: string; to: string; count: number; selection: string }
export type LocalSpaceKind = "viewerCache" | "originalAudio";
export interface IdleModel { quality: Exclude<Quality, "fast">; bytes: number; incomplete: boolean; token: string }
export interface LocalUsage {
  total: number;
  groups: Partial<Record<"models" | "history" | "audio" | "remoteAudio" | "frames" | "imports" | "other", number>>;
}
export interface AudioSelection { scope: string; files: string[] }
export interface RecoveryClip {
  segment: { file: string; track: "mic" | "sys"; t_start: string; t_end: string; dbfs: number };
  fingerprint: string;
}
export interface RecoverySelection { id: string; start: string; version: string; clips: RecoveryClip[] }
export interface RecoverableRecording extends RecoverySelection { end: string; reason: "skipped" | "failed" }
export interface PendingMeeting {
  id: string; start: string; end: string | null; phase: "recording" | "pending" | "retry" | "failed";
}
export interface ExpiringRecording { recording: RecoverableRecording; deadline: number }
export interface RecoveryDay {
  scope: string;
  recordings: RecoverableRecording[];
  meetings?: PendingMeeting[];
  expiring?: ExpiringRecording[];
}
export interface LocalSpace { needsCheck?: boolean; bytes: number; freedBytes: number; incomplete: boolean; selection?: AudioSelection }
export type HistoryBackupKeyFormat = "database" | "sealed";
export type HistoryBackupVerification = { status: "ok"; count: number; first: string | null; last: string | null }
  | { status: "live_database" | "incomplete" | "not_history" | "missing_secrets" | "invalid_key" | "wrong_key" | "root_or_secrets" | "unreadable" | "unavailable" };
export type CloudBackup = {
  provider: "s3" | "webdav"; endpoint: string; username: string; password: string; bucket: string; region: string;
};
export type BackupMedia = { recordings: number; frames: number; pending: number };
type BackupSelection = { folder?: string; cloud?: CloudBackup; point: string | null; format: HistoryBackupKeyFormat; secret: string };
export type IncrementalBackupState = {
  cloud?: boolean;
  drive?: boolean;
  store?: string;
  selection_id?: string;
  include_media?: boolean;
  media_scope?: "audio" | "frames";
  requires_cut_key?: boolean;
  path: string; last?: { created_at: string; records: number; media?: BackupMedia }; error?: string;
};
export type ArchiveStatus = {
  enabled: boolean; eligible: boolean; target: "folder" | "drive" | "cloud"; plan: string;
  recordings: number; frames: number; saved_at?: string; checked_at?: string; checked?: number; total?: number;
  issue?: "unavailable" | "changed" | "incomplete" | "failed";
};
export type BackupPoint = { id: string | null; created_at: string; sealed: boolean };
export type BackupRecording = { token: string; day: string; time?: string; bytes: number };
export type LinkedAction = "status" | "prepare" | "enable" | "run" | "stop" | "archive-enable" | "archive-disable";
export type LinkedRecordings = {
  enabled: boolean; available: boolean; slot?: string; file?: string; last?: string;
  recordings?: number; pending?: number; copied?: boolean;
  archive_available?: boolean; archive_enabled?: boolean; archive_session?: string;
  archive_count?: number; archive_last?: string; archive_issue?: LinkedRecordings["issue"];
  library_backup?: NonNullable<DeviceSettings["library_backup"]> & { records?: number };
  issue?: "waiting" | "changed" | "empty" | "failed" | "busy";
};
export type BackupRecovery = {
  recordings_only?: boolean;
  key_verified: boolean;
  database: { records: number; first: string | null; last: string | null; warning?: string };
  warning?: string;
  records_by_platform?: Record<"mac" | "windows" | "android" | "watch" | "agent" | "other", number>;
  deletions: "matched" | "none" | "unknown";
  media_check: "verified" | "index_only" | "none" | "failed";
  recording_review?: {
    source: "cloud" | "folder" | "file"; checked_at: string; days: number;
    inspected: number; checked: number; eligible: number;
  };
  media?: BackupMedia;
};
export type BackupSpace = {
  points: number; keep: number; used_bytes: number; estimated_bytes: number | null;
  removable_points: number; extra_archive_point?: boolean; reclaimable_bytes: number; plan: string | null;
  limit_bytes: number | null; monthly_upload_bytes: number | null;
  warning: "storage" | "upload" | "disk" | null;
};
export type BackupPruned = { removed_points: number; removed_bytes: number; incomplete: boolean };
/** What one read of the enabled sources added, and which sources failed. */
export type ImportReceipt = { accepted: number; failed: string[]; finished_at: string };
export type BackupCreateResult = { path: string; records: number; created_at: string };
export type PackedBackup = BackupCreateResult & { written_bytes: number; media: BackupMedia };
// The bridge fills in the local or paired Windows device identity.
export type RecordCorrection = Required<Pick<HistoryRecord, "id" | "t_start" | "title" | "body" | "sensitivity">> & { corrects: string; context?: NonNullable<HistoryRecord["context"]>; expected_version_id?: string };
const entry = (base: string, id: string) => base + "/" + encodeURIComponent(id);

export class RequestError extends Error {
  constructor(readonly status: number, readonly reason?: string, readonly serviceCode?: string) {
    super("Backend request failed");
  }
}

export { requestErrorMessage } from "./words";

// A watch can be managed only on the computer that paired it. Pin these writes to that local generation.
function watchManagementQuery(id: string, generation?: number): Query | undefined {
  if (!id.startsWith("watch-")) return undefined;
  if (generation === undefined) throw new RequestError(403);
  return { backend_generation: String(generation) };
}

async function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  const path = String(args?.path ?? "");
  const extension = name === "extension_manage" ? args?.request as ExtensionRequest | undefined : undefined;
  const removesHistory = (name === "settings_restore_local_backup" && !(args?.request as { output?: string })?.output)
    || (extension?.action === "uninstall" && extension.deleteRecords)
    || (name === "hub_request" && (args?.method === "DELETE" && (path.startsWith("/v1/records/") || /^\/v1\/media\/[^/]+$/.test(path) || /^\/v1\/days\/[^/]+\/segments\//.test(path))
      || args?.method === "POST" && path === "/v1/privacy/forget"));
  if (!removesHistory) return invoke<T>(name, args);
  const invalidate = () => invoke("panel_invalidate_reads").catch(() => {});
  await invalidate();
  try { return await invoke<T>(name, args); }
  finally { await invalidate(); }
}

export const importArchives = (uris: string[]) => command<void>("wechat_import_drop", { uris });
export const nextWeChatImport = () => command<ImportView | null>("wechat_import_next");
export const actOnWeChatImport = (ticket: number, action: ImportAction) =>
  command<ImportView | null>("wechat_import_action", { ticket, action });
export const watchWeChatImport = (refresh: () => void) =>
  listen("wechat-import-ready", refresh);

function noteButton(button: DiagnosticButton) {
  return command<void>("diagnostic_button", { button }).catch(() => {});
}

export async function hubRequest<T>(
  path: string, { method = "GET", query, body, missing, signal }: {
    method?: Method; query?: Query; body?: unknown; missing?: null; signal?: AbortSignal;
  } = {},
): Promise<T> {
  let response: HubResponse;
  const pending = path === "/v1/ask" && signal ? registerAsk(signal) : undefined;
  try {
    response = await command<HubResponse>("hub_request", { method, path, query, body, cancelChannel: pending?.channel });
  } catch (error) {
    throw new RequestError(0, typeof error === "string" ? error : error instanceof Error ? error.message : undefined);
  } finally { pending?.done(); }
  if (response.status === 404 && missing === null) return null as T;
  if (response.status < 200 || response.status >= 300) {
    const code = (response.body as { error?: unknown } | null)?.error;
    throw new RequestError(response.status, undefined, typeof code === "string" ? code : undefined);
  }
  if (typeof response.body === "string") throw new RequestError(0, "bad_response");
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

const generationQuery = ({ generation }: SegmentTarget) => ({ backend_generation: String(generation) });
const confirmed = ({ t_start, record_ids, description }: SegmentTarget) => ({ t_start, record_ids, expected_description: description });

// The sidebar and timeline can share a synchronous read, but a withdrawal
// may remount them before the next microtask. Never share across that reset.
let statusRead: { epoch: number; response: Promise<ServiceStatus> } | undefined;
function serviceStatus() {
  const epoch = cutResourceEpoch();
  if (statusRead?.epoch !== epoch) {
    const response = hubRequest<ServiceStatus>("/v1/status");
    statusRead = { epoch, response };
    queueMicrotask(() => { if (statusRead?.response === response) statusRead = undefined; });
  }
  return statusRead.response;
}

export const api = {
  status: () => command<StatusSnapshot>("get_status"),
  sessionTools: () => command<SessionState>("session_tools"),
  importRecentSession: (source: string) => command<SessionImportReceipt>("import_recent_session", { source }),
  setSessionTool: (source: string, enabled: boolean) => command<SessionState>("set_session_tool_enabled", { source, enabled }),
  screenExclusions: () => command<ScreenExclusions>("screen_exclusions"),
  setScreenExclusion: (kind: ExclusionKind, value: string, excluded: boolean, since?: number) =>
    command<ScreenExclusions>("set_screen_exclusion", { kind, value, excluded, ...(since != null && { since }) }),
  pickExclusionApp: () => command<string | null>("pick_exclusion_app"),
  sourceHealth: async (device: string) => (await hubRequest<{ source_health?: SourceHealth }>("/v1/status", { query: { source_device: device } })).source_health,
  recentScreenApps: async (device: string) => {
    const { records } = await hubRequest<RecordPage>("/v1/records", { query: {
      device, source: "windows.screen", from: new Date(Date.now() - 7 * 86_400_000).toISOString(), limit: "100",
    } });
    return records.flatMap(record => record.context?.app ? [record.context.app.toLowerCase()] : []);
  },
  onStatus: (apply: (snapshot: StatusSnapshot) => void) => listen("status-changed", apply),
  setRecordingPause: (action: RecordingPauseAction) => {
    if (action !== "retry_save") void noteButton(action === "resume" ? "capture.resume" : "capture.pause");
    return command<StatusSnapshot>("set_recording_pause", { action });
  },
  source: (source: Source, enabled: boolean) => command<StatusSnapshot>("set_source_enabled", { source, enabled }),
  sync: () => command<void>("sync_plugins_now"),
  logs: () => command<void>("open_logs_folder"),
  openDataFolder: () => command<void>("open_data_folder"),
  localSettings: async () => {
    const [local, firstWeekday] = await Promise.all([
      command<LocalSettings>("settings_local"),
      command<number | null>("calendar_week_start").catch(() => null),
    ]);
    return { ...local, firstWeekday };
  },
  shareText: (title: string, text: string) => command<void>("share_text", { title, text }),
  revealTaskPath: (path: string) => command<boolean>("reveal_task_path", { path }),
  setLanguage: (language: LanguagePreference) => command<void>("settings_language", { language }),
  autostart: () => command<boolean>("autostart_is_enabled"),
  setAutostart: (enabled: boolean) => command<void>("autostart_set", { enabled }),
  checkUpdate: () => updateCheck(() => command<RawUpdateCheck>("check_update")),
  microphones: () => command<MicrophoneChoices>("audio_microphones"),
  setMicrophone: (setting: string) => command<void>("audio_set_microphone", { setting }),
  openMicrophoneSettings: () => command<void>("audio_open_microphone_settings"),
  openLanguageSettings: () => command<void>("screen_text_open_language_settings"),
  openAgentInstaller: (installer: AgentInstaller) => command<void>("agent_open_installer", { installer }),
  audioRetention: async () => (await hubRequest<{ retention_days: number }>("/v1/audio/settings")).retention_days,
  setAudioRetention: (days: number) => hubRequest<{ retention_days: number }>("/v1/audio/settings", { method: "PUT", body: { retention_days: days } }),
  voiceSample: (id: string) => command<{ mime: string; data: string }>("audio_voice_sample", { id }),
  playVoice: (id: string, playback: number) => command<boolean>("voice_sample_play", { id, playback }),
  controlPlayback: (playback: number, action: "pause" | "resume" | "stop") => command<void>("control_playback", { playback, action }),
  voiceResolved: () => command<void>("audio_voice_resolved"),
  recoveryDay: (day: string) => command<RecoveryDay>("audio_recovery_day", {
    from: localDay(day).toISOString(), to: localDay(shiftDay(day, 1)).toISOString(),
  }),
  playRecovery: (scope: string, selection: RecoverySelection, playback: number) =>
    command<boolean>("audio_recovery_play", { scope, selection, playback }),
  retryRecovery: (scope: string, selection: RecoverySelection) => command<void>("audio_recovery_retry", { scope, selection }),
  speakers: async () => (await hubRequest<{ speakers: Speaker[] }>("/v1/speakers")).speakers,
  conversation: (recordId: string) => hubRequest<ConversationDetail | null>(entry("/v1/conversations", recordId), { missing: null }),
  previewSegmentCut: (generation: number, request: CutRequest) => hubRequest<CutPreviewReply>(entry("/v1/audio/cut", "preview"), {
    method: "POST", body: { v: 1, request }, query: { backend_generation: String(generation) },
  }),
  commitSegmentCut: (generation: number, body: CutCommit) => hubRequest<CutStatusReply>(entry("/v1/audio/cut", "commit"), {
    method: "POST", body, query: { backend_generation: String(generation) },
  }),
  segmentCutStatus: (generation: number, op: string) => hubRequest<CutStatusReply>(entry("/v1/audio/cut", "status"), {
    method: "POST", body: { v: 1, op }, query: { backend_generation: String(generation) },
  }),
  cancelSegmentCut: (generation: number, op: string) => hubRequest<CutStatusReply>(entry("/v1/audio/cut", "cancel"), {
    method: "POST", body: { v: 1, op }, query: { backend_generation: String(generation) },
  }),
  conversationAudioAvailable: (id: string, revision: string, ranges: { from: number; to: number }[]) =>
    command<boolean[] | undefined>("conversation_audio_available", { id, revision, ranges }),
  conversationAudio: (id: string, revision: string, range: { from: number; to: number }, playback: number) =>
    command<boolean>("conversation_audio_range", { id, revision, range, playback }),
  /** What of these recordings can be transcribed again here, and how. The scope keeps a run from landing in another library. */
  refinementOptions: (roots: string[], records?: { id: string; revision: string }[]) => command<{
    scope: string; availableRoots: string[]; qualities: { quality: Quality; installed: boolean; bytes: number }[];
  }>("audio_refinement_options", records ? { roots, records } : { roots }),
  startRefinement: (run: { scope: string; roots: string[]; quality: Quality; allowDownload: boolean }) =>
    command<string>("audio_refinement_start", run),
  refinementState: (operationId: string) => command<{ phase: string; error?: string | null } | null>("audio_refinement_state", { operationId }),
  participantAlias: (id: string, body: {
    v: number; record_id: string; revision_id: string; line_index: number; alias_revision: string; expected_alias_revision: string | null; name: string;
  }) => hubRequest(entry("/v1/conversations", id) + "/participant-alias", { method: "PATCH", body }),
  forwardedChatLink: (id: string) => hubRequest<{ link: { chat: string; target: string } | null }>(entry("/v1/records", id) + "/wechat-chat-link"),
  unlinkForwardedChat: (id: string, target: string) => hubRequest(entry("/v1/records", id) + "/wechat-chat-link", { method: "POST", body: { target } }),
  purgeAudio: () => hubRequest("/v1/audio/purge", { method: "POST" }),
  runSource: (source: Source) => command<StatusSnapshot>("settings_run_source", { source }),
  pickExtensionPath: (directory: boolean, key?: string) => command<string | null>("extension_pick_path", onMac() ? { directory, key } : { directory }),
  manageExtension: (request: ExtensionRequest) => command<ExtensionResponse>("extension_manage", { request }),
  runExtension: (id: string) => command<StatusSnapshot>("extension_run", { id }),
  syncAll: () => command<{ snapshot: StatusSnapshot; receipt: ImportReceipt }>("settings_sync_all"),
  importHistory: (range: "recent" | "all") => command<ImportReceipt>("settings_import_history", { range }),
  noteDiagnosticButton: noteButton,
  /** The count of AI reads that this window showed last for the same day and backend, kept in memory only. */
  readsShown: async (day: string, scope: string, count: number) => {
    return invoke<number | null>("reads_shown", { day, scope, count });
  },
  reportContext: (fromMs: number, toMs: number) => command<ReportContext>("diagnostic_report_context", { fromMs, toMs }),
  openDiagnosticIssue: async (url: string) => {
    return command<void>("diagnostic_open_issue", { url });
  },
  diagnostics: () => command<Record<string, unknown>>("settings_diagnostic"),
  localUsage: () => command<LocalUsage>("settings_local_usage"),
  linkedRecordings: (action: LinkedAction, generation: number, slot?: string, archive_session?: string) =>
    command<LinkedRecordings>("settings_linked_recordings", { action, generation, ...(slot ? { slot } : {}),
      ...(archive_session ? { archive_session } : {}) }),
  idleModels: () => command<IdleModel[]>("settings_idle_models"),
  removeIdleModel: (selection: IdleModel) => command<void>("settings_remove_idle_model", { selection }),
  localSpace: (kind: LocalSpaceKind, reclaim = false, selection?: AudioSelection, checkHistory?: boolean) =>
    command<LocalSpace>("settings_local_space", { kind, reclaim, selection, checkHistory }),
  exportKeys: () => command<string>("settings_export_keys"),
  copySecret: (text: string) => command<void>("copy_secret", { text }),
  /** The system's folder dialog with a line of explanation, its own name for the button and at most one choice. */
  pickFolder: (text: { confirm: string; note: string; option?: string }) =>
    command<{ path: string; option: boolean } | null>("settings_pick_folder", { text }),
  pickBackupFolder: (kind: "folder" | "drive" | "file", text: { confirm: string; note: string }) =>
    onMac() ? command<{ path: string; option: boolean } | null>("mac_backup_folder", { kind })
      : command<{ path: string; option: boolean } | null>("settings_pick_folder", { text }),
  exportRecords: (folder: string, includePrivate: boolean) => command<void>("settings_export_records", { folder, includePrivate }),
  importRecords: (folder: string) =>
    command<{ imported: number; skipped: number; rejected: number }>("settings_import_records", { folder }),
  pickBackupDestination: () => command<string | null>("settings_pick_backup_destination"),
  pickBackupFile: () => command<string | null>("settings_pick_backup_file"),
  createBackup: (parent: string) => command<BackupCreateResult>("settings_create_backup", { parent }),
  packBackup: (parent: string) => command<PackedBackup>("settings_pack_backup", { parent }),
  finishInitialHistoryChoice: () => command<StatusSnapshot>("settings_finish_initial_history_choice"),
  incrementalBackupStatus: () => command<IncrementalBackupState | null>("settings_incremental_backup_status"),
  archiveStatus: (generation: number) => command<ArchiveStatus | null>("settings_archive_status", { generation }),
  enableArchive: (generation: number, plan: string) => command<ArchiveStatus>("settings_archive_enable", { generation, plan }),
  disableArchive: (generation: number, plan: string) => command<ArchiveStatus>("settings_archive_disable", { generation, plan }),
  checkArchive: (generation: number, plan: string) => command<ArchiveStatus>("settings_archive_check", { generation, plan }),
  estimateBackup: () => command<{ estimated_bytes: number }>("settings_estimate_backup"),
  backupSpace: (keep: number) => command<BackupSpace>("settings_backup_space", { keep }),
  pruneBackup: (keep: number, plan: string) => command<BackupPruned>("settings_prune_backup", { keep, plan }),
  disconnectCloudBackup: () => command<boolean>("settings_disconnect_cloud_backup"),
  disconnectDriveBackup: () => command<boolean>("settings_disconnect_drive_backup"),
  saveDriveBackup: (parent: string) => command<IncrementalBackupState>("settings_save_incremental_backup", { parent, drive: true }),
  saveIncrementalBackup: (parent?: string, cloud?: CloudBackup, expand?: string) =>
    command<IncrementalBackupState>("settings_save_incremental_backup", { parent: parent ?? null, cloud: cloud ?? null, expand: expand ?? null }),
  listBackupPoints: (folder?: string, cloud?: CloudBackup) => command<BackupPoint[]>("settings_list_backup_points", { folder: folder ?? null, cloud: cloud ?? null }),
  verifyBackupRecovery: (request: BackupSelection) => command<BackupRecovery>("settings_verify_backup_recovery", { request }),
  listBackupRecordings: (request: BackupSelection) =>
    command<BackupRecording[]>("settings_list_backup_recordings", { request }),
  extractBackupMedia: (request: BackupSelection & { output: string; recording?: string }) =>
    command<BackupMedia & { folder: string }>("settings_restore_local_backup", { request }),
  restoreLocalBackup: (request: BackupSelection) =>
    command<{ database: { records: number; warning?: string }; warning?: string }>("settings_restore_local_backup", { request }),
  pickHistoryBackup: () => command<string | null>("settings_pick_history_backup"),
  verifyHistoryBackup: (request: { file: string; format: HistoryBackupKeyFormat; secret: string }) =>
    command<HistoryBackupVerification>("settings_verify_history_backup", { request }),
  openStatus: (section?: "usage") => command<void>("settings_open_status", { section }),
  serviceStatus,
  hubTimeZone: async () => (await api.serviceStatus()).timezone?.current,
  models: () => hubRequest<ModelSettings>("/v1/settings/models"),
  saveModels: (tiers: ModelTiers, credentials?: Partial<Record<ModelTask, string>>, revision?: string) =>
    hubRequest<ModelSettings>("/v1/settings/models", { method: "PUT", body: { tiers, credentials, revision } }),
  testModel: (tier: Tier, config: ModelConfig, language: Lang, key?: string) =>
    command<ModelTest>("settings_test_model", { body: { tier, config, key }, language }),
  modelCatalog: (preset: string) => hubRequest<{ models: string[] }>("/v1/settings/models/catalog", { method: "POST", body: { preset } }),
  localModels: (base_url: string) => hubRequest<{ models: string[] }>("/v1/settings/models/local", { method: "POST", body: { base_url } }),
  authorizeOpenRouter: (draft: string, language: Lang) => command<void>("authorize_openrouter", { draft, language }),
  cancelOpenRouter: (draft: string) => command<void>("cancel_openrouter", { draft }),
  testOpenRouter: (draft: string, tier: Tier, config: ModelConfig, language: Lang) =>
    command<ModelTest>("test_openrouter", { draft, body: { tier, config }, language }),
  saveOpenRouter: (draft: string, tier: ModelTask, tiers: ModelTiers, credentials: Partial<Record<ModelTask, string>>, revision: string, language: Lang) =>
    command<ModelSettings>("save_openrouter", { draft, tier, body: { tiers, credentials, revision }, language }),
  saveKey: (provider: KeyProvider, key: string) => hubRequest(entry("/v1/settings/keys", provider), { method: "PUT", body: { key } }),
  deleteKey: (provider: string) => hubRequest(entry("/v1/settings/keys", provider), { method: "DELETE" }),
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
  forgetRecent: ({ minutes, to, selection }: RecentDeletionPreview, generation: number) =>
    hubRequest<{ deleted: number }>("/v1/privacy/forget",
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
  renameProject: (id: string, name: string) => hubRequest<Project>(entry("/v1/projects", id), { method: "PATCH", body: { name } }),
  mergeProject: (id: string, target: string) => hubRequest<Project>(entry("/v1/projects", id) + "/merge", { method: "POST", body: { target } }),
  removeProject: (id: string) => hubRequest(entry("/v1/projects", id), { method: "DELETE", missing: null }),
  threads: (query?: { project?: string; status?: TaskStatus; cursor?: string; limit?: string }) =>
    hubRequest<{ threads: TaskSummary[]; next_cursor: string | null }>("/v1/threads", { query }),
  setTaskStatus: (id: string, status: "active" | "done" | "abandoned") =>
    hubRequest<TaskSummary>(entry("/v1/threads", id), { method: "PATCH", body: { status } }),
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
  organizeNow: () => {
    void noteButton("summary.run");
    return hubRequest<{ request: DistillRequest | null; already_organizing: boolean; cooldown: { kind?: string | null; until: string } | null }>(
      "/v1/distill/requests", { method: "POST", body: { kind: "organize_now" } });
  },
  requests: async () => (await hubRequest<{ requests: DistillRequest[] }>("/v1/distill/requests")).requests,
  updateNotice: () => command<{ version: string } | null>("update_notice"),
  settingsUpdateNotice: () => command<{ version: string } | null>("update_notice", { includeSkipped: true }),
  skipUpdate: () => command<void>("skip_update"),
  installUpdate: () => command<void>("install_update"),
  agents: async () => (await hubRequest<{ tools: AgentState[] }>("/v1/settings/agents")).tools,
  timeline: (filter: { project_id: string } | { thread_id: string } | { q: string }, before?: string | null) =>
    hubRequest<TimelinePage>("/v1/timeline", { query: { ...filter, ...(before ? { before } : {}) } }),
  // The remote wire budget can omit a large body, so keep it optional.
  recordSources: async (bounds: { from: string; to: string }) => (await hubRequest<{ sources: string[] }>("/v1/records/sources", { query: bounds })).sources,
  ask: (body: AskInput, signal?: AbortSignal) => hubRequest<AskReply>("/v1/ask", { method: "POST", body, signal }),
  searchRecords: (q: string, cursor?: string | null, filters?: { from?: string; to?: string; source?: string }, preferLive = false) => {
    // Only native search requests include this hint. A recheck tries the
    // service first, then reads local copies once if the service is offline.
    const recheck = preferLive && !cursor?.startsWith("offline.");
    const preview: Query = (!recheck || !cursor) ? { sync_search: recheck ? "0" : "1" } : {};
    return hubRequest<RecordPage<SearchHit>>("/v1/records", {
      query: { ...(q ? { q } : {}), ...filters, limit: "50", body: "1", ...preview, ...(cursor ? { cursor } : {}) },
    });
  },
  chatRecordCandidates: (query: { from: string; to: string; source: string }) =>
    hubRequest<RecordPage<RecordSummary>>("/v1/records", { query: { ...query, limit: "500" } }),
  panelRecords: (from?: string) => hubRequest<RecordPage<HistoryRecord>>("/v1/records", {
    query: from ? { from, limit: "500" } : { limit: "40", body: "1" },
  }),
  timelineLocation: (id: string, generation?: number) => hubRequest<{ date: string; segment_id: string | null; thread_id?: string | null }>(
    entry("/v1/timeline/record", id), { query: generation === undefined ? undefined : { backend_generation: String(generation) } },
  ),
  day: (date: string, skipMissingSync = false, generation?: number) => hubRequest<DayView | null>(entry("/v1/days", date), {
    missing: null, query: skipMissingSync || generation !== undefined ? {
      ...(skipMissingSync && { skip_missing_sync: "1" }),
      ...(generation !== undefined && { backend_generation: String(generation) }),
    } : undefined,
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
  historyGroups: async (day: string) => {
    const data = await hubRequest<HistoryGroups>("/v1/history/segments", { query: dayRange(day) });
    // A partial response must stay inside the retryable day/search read.
    // Never let a missing list throw from the shared rendering tree.
    if (!Array.isArray(data?.segments) || !Array.isArray(data.conversations)
      || data.segments.some(group => !Array.isArray(group?.record_ids))
      || data.conversations.some(group => !Array.isArray(group?.record_ids))) {
      throw new RequestError(0, "bad_response");
    }
    return data;
  },
  correctRecord: async (correction: RecordCorrection) => {
    const result = await hubRequest<{ accepted: number; duplicates: number; rejected: unknown[] }>("/v1/records", {
      method: "POST",
      body: { ...correction, schema: 1, source: "manual.correction", kind: "event", capture: { method: "manual" } },
    });
    // The Hub can reject a record even when the HTTP request succeeded. A retry may find the same ID already saved.
    if (result?.rejected?.length !== 0 || (result.accepted !== 1 && result.duplicates !== 1)) throw new RequestError(422);
  },
  addNote: async (record: NoteRecord) => {
    const result = await hubRequest<{ accepted: number; duplicates: number }>("/v1/records", { method: "POST", body: record });
    if (result?.accepted !== 1 && result?.duplicates !== 1) throw new RequestError(422, "note_rejected");
  },
  deleteRecord: (id: string, version: string, generation?: number) => hubRequest(entry("/v1/records", id), {
    method: "DELETE", query: { expected_version_id: version, ...(generation !== undefined && { backend_generation: String(generation) }) },
  }),
  record: (id: string) => hubRequest<HistoryRecord | null>(entry("/v1/records", id), { missing: null }),
  catchUpToday: (canonicalDay: string) => command<DistillRequest | null>("catch_up_today", { canonicalDay }),
  // The backend checks every part of the target again, so a segment that changed since it was shown is never touched.
  correctSegment: (target: SegmentTarget, description: string) => {
    void noteButton("segment.rewrite.confirm");
    return hubRequest(entry("/v1/days/" + target.date + "/segments", target.id), {
      method: "PATCH", query: generationQuery(target), body: { ...confirmed(target), description },
    });
  },
  deleteSegment: (target: SegmentTarget) => {
    void noteButton("segment.delete.confirm");
    return hubRequest<{ deleted: number }>(entry("/v1/days/" + target.date + "/segments", target.id), {
      method: "DELETE", query: generationQuery(target), body: confirmed(target),
    });
  },
  excludeSegment: async (target: SegmentTarget) => {
    const receipt = await hubRequest<{ excluded: number }>(entry("/v1/days/" + target.date + "/segments", target.id) + "/exclude", {
      method: "POST", query: generationQuery(target), body: { t_start: target.t_start, record_ids: target.record_ids },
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
  remoteCommitSwitch: () => {
    void noteButton("device.pair");
    return command<RemoteBackendSnapshot>("remote_commit_switch");
  },
  remoteReconnectRetained: (hubId: string, manualAddr?: string) =>
    command<CheckedTarget>("remote_reconnect_retained", { hubId, manualAddr: manualAddr || null }),
  remoteDismissUnfinishedPairing: () => command<RemoteBackendSnapshot>("remote_dismiss_unfinished_pairing"),
  remoteReauthenticate: (manualAddr?: string) => command<RemoteBackendSnapshot>("remote_reauthenticate", { manualAddr: manualAddr || null }),
  remotePauseImport: () => command<RemoteBackendSnapshot>("remote_pause_import"),
  remoteResumeImport: () => command<RemoteBackendSnapshot>("remote_resume_import"),
  remoteReturnPreview: () => command<{ empty: boolean; pending: number | null }>("remote_return_preview"),
  remoteCancelReturn: () => command<RemoteBackendSnapshot>("remote_cancel_return"),
  remoteRecoverSwitch: () => command<RemoteBackendSnapshot>("remote_recover_switch"),
  remoteImportIssue: (id: string, retry: boolean) => command<RemoteBackendSnapshot>("remote_import_issue", { id, retry }),
  remoteSwitchBack: (allowEmpty: boolean) => {
    void noteButton("device.disconnect");
    return command<RemoteBackendSnapshot>("remote_switch_back", { allowEmpty });
  },
  remoteDeleteBackup: () => command<RemoteBackendSnapshot>("remote_delete_backup"),
  relaySettings: () => hubRequest<RelaySettings>("/v1/settings/relay"),
  saveRelay: (body: { mode: "off" } | { mode: "sync"; url?: string; code?: string }) =>
    hubRequest<RelaySettings>("/v1/settings/relay", { method: "PUT", body }),
  testRelay: (url: string) => hubRequest<RelayTestResult>("/v1/settings/relay/test", { method: "POST", body: { url } }),
  deviceSettings: () => hubRequest<DeviceSettings>("/v1/settings/devices"),
  createDevicePairing: (role: "view" | "admin") =>
    hubRequest<DeviceInvitation>("/v1/settings/devices/pairing", { method: "POST", body: { role } }),
  cancelDevicePairing: () => hubRequest<{ ok: boolean }>("/v1/settings/devices/pairing", { method: "DELETE" }),
  renameDevice: (id: string, name: string, watchGeneration?: number) =>
    hubRequest<{ id: string; name: string }>(entry("/v1/settings/devices", id) + "/name",
      { method: "PUT", query: watchManagementQuery(id, watchGeneration), body: { name } }),
  configureDeviceBackup: (id: string, enabled: boolean, selection: string, generation: number) =>
    hubRequest<{ ok: boolean }>(entry("/v1/settings/devices", id) + "/backup", {
      method: "PUT", query: { backend_generation: String(generation) }, body: { enabled, selection },
    }),
  updateDeviceRole: (id: string, body: { role: DeviceRole; manage_shared?: boolean }) =>
    hubRequest<unknown>(entry("/v1/settings/devices", id) + "/role", { method: "PUT", body }),
  refreshDeviceDiscovery: () => command<void>("refresh_device_discovery"),
  deviceFirewall: () => command<"allowed" | "blocked" | "public" | "unknown">("device_firewall"),
  allowDevicePort: () => command<"allowed" | "blocked" | "public" | "unknown">("allow_device_port"),
  hubPort: () => hubRequest<{ port: number; locked: boolean }>("/v1/settings/hub"),
  setHubPort: (port: number) => hubRequest<{ port: number; restarting: boolean }>("/v1/settings/hub", { method: "PUT", body: { port } }),
  offlineHubPort: () => command<{ port: number; locked: boolean }>("offline_hub_port"),
  setOfflineHubPort: (port: number) => command<void>("set_offline_hub_port", { port }),
  waitingRecords: () => command<number | null>("waiting_records"),
  removeDevice: (id: string, watchGeneration?: number) => hubRequest<unknown>(entry("/v1/settings/devices", id),
    { method: "DELETE", query: watchManagementQuery(id, watchGeneration) }),
  agentReads: async () => (await hubRequest<{ reads: AuditRead[] }>("/v1/audit")).reads,
  prepareBackendAgain: () => command<void>("prepare_backend_again"),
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
