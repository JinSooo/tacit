import type { PointSource, Turn } from "../../packages/record/conversation-transcript";
// Wire projections from hub/src/distill/store.ts and hub/src/distill/day-review.ts.
// Importing those .ts sources pulls the Bun/Node service into the standalone NSH type check.
export interface ProjectEvidence {
  id: string;
  source: string;
  t_start: string;
}

export interface Project {
  confirmed?: boolean | 0 | 1;
  id: string;
  name: string;
  brief?: string | null;
  last_ms?: number | null;
}

export type TaskStatus = "active" | "paused" | "done" | "abandoned" | "archived";

export interface TaskSummary {
  id: string;
  title: string;
  brief?: string | null;
  open?: string[];
  project_id?: string | null;
  status?: TaskStatus | null;
  last_ms?: number | null;
  needs_regen?: boolean | 0 | 1 | null;
}

export interface Fact {
  id: string;
  kind: "decision" | "rejected" | "open" | "next" | "inference";
  text: string;
  evidence: string[];
  thread_id?: string | null;
  project_id?: string | null;
  reason?: string | null;
  confidence?: number | null;
  origin: "llm" | "user";
  invalid_at?: string | null;
  superseded_by?: string | null;
}

export interface TaskDetail extends TaskSummary {
  detail?: {
    goal?: string | null;
    progress?: string | null;
    people?: string[];
    artifacts?: Record<string, unknown>;
    quotes?: { record_id: string; text: string }[];
  } | null;
  facts?: Fact[];
}

export interface TaskEvidence extends TaskDetail {
  records?: RecordSummary[];
}

export interface Pending {
  id: string;
  kind: "project" | "merge" | "voice";
  payload: Record<string, unknown>;
}

/** The payload of a `voice` pending item (`hub/src/audio.ts` pendingPayload). */
export interface VoicePayload {
  speaker_id: string;
  label?: string;
  conversations?: number;
  seconds?: number;
  samples?: { id: string; mime: string; at?: string; said?: string }[];
  samples_pending?: boolean;
}

/** `GET /v1/speakers` (the part the question needs). */
export interface Speaker {
  id: string;
  label: string;
  name: string | null;
  is_me: boolean;
  confirmed: boolean;
  conversations: number;
  seconds: number;
}

/** `GET /v1/conversations/<record id>` (`hub/src/conversations.ts` conversationDetail). */
export interface ConversationDetail {
  id: string;
  record_ids: string[];
  start: string;
  end: string;
  app: string | null;
  /** `ready`: a summary was written; `short`, `waiting`, `private`: none (yet). */
  state: "ready" | "waiting" | "short" | "private" | "excluded" | "unavailable" | "writing" | "refused" | "failed" | "stale";
  title: string | null;
  summary: string | null;
  points: string[];
  point_sources?: PointSource[][];
  turns: Turn[];
  records: ConversationRaw[];
}

export interface ConversationRaw {
  id: string;
  segment_cut?: boolean;
  revision_id?: string;
  t_start: string;
  t_end: string | null;
  body: string;
  line_corrections?: { line_index: number; original_text: string }[];
  speaker_corrections?: { line_index: number; original_speaker: string }[];
  participant_aliases?: { participant: string; name: string | null; alias_revision: string }[];
}

export interface SourceApp {
  source: string;
  app?: string | null;
  name?: string | null;
}

export interface TimelineItem {
  reading_group?: string;
  id: string;
  title: string;
  description?: string;
  excerpt?: string;
  title_kind?: "conversation";
  t_start: string;
  t_end: string;
  active_seconds: number;
  active_intervals?: { start: string; end: string }[] | null;
  evidence?: { source: string; at: string }[];
  sources: string[];
  apps?: SourceApp[];
  record_ids?: string[];
  devices?: string[];
  project_id?: string | null;
  thread_id?: string | null;
  /** A draft added after its day ended. It stays until that day is organized again. */
  late?: boolean;
  /** Organized, but without an action, result or decision worth a line of its own. */
  quiet?: boolean;
  /** `focus`: a longer stretch in one app, built from the records without a model. */
  kind?: string;
}

export type DayChapter = { text: string } & (
  { start: string; end: string } | { t_start: string; t_end: string }
);

export interface DayView {
  date: string;
  day_start?: string;
  day_end?: string;
  detail: {
    summary?: string | null;
    overview_closed?: boolean;
    cutoff?: string | null;
    items?: TimelineItem[];
    omitted_record_ids?: string[];
    timeline?: DayChapter[];
  } | null;
  drafts?: TimelineItem[];
  failed?: boolean;
  needs_regen?: number;
}

// GET /v1/records/:id (hub/src/server.ts, StoredRecord in hub/src/db.ts).
export interface RecordSummary {
  id: string;
  /** Offline projections keep the original ID while replacing the body with the latest version. */
  version_id?: string;
  sync_copy?: boolean;
  kind?: "span" | "event";
  source: string;
  title: string;
  device?: string;
  corrects?: string | null;
  sensitivity?: "normal" | "private" | "redacted";
  redactions?: number;
  capture?: { method?: string; confidence?: number };
  t_start: string;
  t_end?: string | null;
  context?: { app?: string | null; window?: string | null; url?: string | null; repo?: string | null; cwd?: string | null;
    chat?: string | null; place?: string | null; extra?: Record<string, unknown> } | null;
}

export interface HistoryRecord extends RecordSummary {
  body: string;
  source_ref?: string | null;
  corrections?: HistoryRecord[];
}

export interface RecordQuote {
  record_id: string;
  version_id: string;
  text: string;
  source: string;
  t_start: string;
  version_source: string;
  version_time: string;
}

export interface RecordAgentReadPage {
  reads: { at: string; tool: string; kind: "search" | "get" }[];
  next_cursor: string | null;
}

export interface RecordPage<T extends RecordSummary = RecordSummary> {
  records: T[];
  offline?: boolean;
  next_cursor: string | null;
}

export interface HistorySegment {
  id: string;
  start_ms: number;
  end_ms?: number;
  active_seconds?: number;
  private?: number;
  thread: { id: string; title: string; brief: string | null; status?: string | null; project_name?: string | null; project_id?: string | null } | null;
  apps: (SourceApp & { records?: number; seconds?: number })[];
  record_ids: string[];
}

export interface HistoryGroups {
  segments: HistorySegment[];
  conversations: { title?: string | null; record_ids: string[]; start_ms?: number; end_ms?: number }[];
}

export interface TimelineDay {
  date: string;
  items: TimelineItem[];
}

export interface TimelinePage {
  days: TimelineDay[];
  next_cursor: string | null;
}

export interface RecordSearchFocus {
  project?: string;
  passage?: import("./search/focus").PassageFocus;
  version: string;
  query: string;
}

export interface TimelineFocus {
  day: string;
  canonicalDay?: string;
  record?: string;
  segment?: string;
  segmentStart?: string;
  search?: RecordSearchFocus;
}


// hub/src/distill/requests.ts, hub/src/status.ts and hub/src/agents-install.ts.
export interface DistillRequest {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  kind: "round" | "backfill" | "regen_days" | "organize_now";
  from?: string;
  to?: string;
  error?: string | null;
  unfinished_drafts?: number | null;
  progress?: { done: number; total: number } | null;
  created_at?: string;
}

export interface BackendStatus {
  distill: {
    config_error: string | null;
    last_ok_at: string | null;
  };
}

export interface AgentState {
  id: string;
  label: string;
  installed: boolean;
  connected: boolean;
  partial?: boolean;
  latest_query?: { at: string; ok: boolean; returned: boolean };
}

export type Source = "agent-sessions" | "browser" | "screen" | "ocr" | "audio" | "wechat";

/** Which language the screenshot recognizer reads: Chinese also reads English, "english" cannot read Chinese. */
export type OcrLanguage = "chinese" | "english" | "other" | "none";

export interface SourceRun {
  running: boolean;
  lastRunAt?: string | null;
  accepted?: number | null;
  warning?: string | null;
  warnings?: string[];
  elapsedSeconds?: number | null;
  error?: string | null;
}

export interface WeChatRun {
  lastRunAt?: string | null;
  added: number;
  chat?: string | null;
  error?: "recognizer_unavailable" | "input_bounds_unavailable" | "read_failed" | "queue_unavailable" | "worker_unavailable" | null;
}

export interface ScreenRun {
  lastRunAt?: string | null;
  acceptedTotal: number;
  ocrLanguage: OcrLanguage;
}

/** Records no backend confirmed yet. `SaveIssue` in windows/src-tauri/src/uploader.rs. */
export type SaveIssue = "encrypted_on_disk" | "refused_on_disk" | "retrying_in_memory" | "save_failed" | "unavailable";

// Tauri get_status, windows/src-tauri/src/{lib,window}.rs.
interface AudioInputReport {
  phase: "off" | "idle" | "receiving" | "interrupted";
  reason?: string | null;
  interruptedAt?: string | null;
  recoveredAt?: string | null;
}

export interface AudioRun {
  state: "off" | "paused" | "preparing" | "recording" | "failed";
  today: number;
  pending: number;
  micDevice?: string | null;
  micNotice?: "disconnected_using_builtin" | "disconnected" | "no_device" | null;
  /** `quiet` is a hint for the settings page. The other two stop the recording. */
  micIssue?: "blocked" | "silent" | "quiet" | null;
  micReport?: AudioInputReport;
  sysReport?: AudioInputReport;
  micFailure?: string | null;
  sysFailure?: string | null;
  failure?: string | null;
  modelError?: string | null;
  modelsReady?: boolean;
  maintenanceFailures?: string[];
  lastSavedAt?: string | null;
  unreadable: number;
}

export interface MicrophoneChoices {
  choices?: { value: string; title: string; disabled: boolean }[];
  messages?: { text: string; warning: boolean }[];
  device?: string;
  setting: string;
  devices: { id: string; name: string; bluetooth: boolean; built_in: boolean }[];
  listed: boolean;
}

export type RemoteChannel =
  | { kind: "direct"; origin: string }
  | { kind: "relay" }
  | { kind: "offline" };

export interface HistoryImportCounts {
  added: number;
  exists: number;
  deleted: number;
  conflict: number;
  rejected: number;
}

export interface HistoryImportSnapshot {
  active: boolean;
  paused: boolean;
  finished: boolean;
  total: number;
  private_count: number;
  confirmed: number;
  counts: HistoryImportCounts;
  last_error: string | null;
  issues?: { id: string; category: string }[];
  retry_pending?: boolean;
}

export interface LocalBackupSnapshot {
  exists: boolean;
  path: string;
  can_delete: boolean;
  frozen_at?: string | null;
  bytes?: number | null;
  private_count?: number | null;
  unuploaded_count?: number | null;
  last_reconciled_at?: string | null;
  delete_block?: "returning" | "busy" | "import_in_progress" | "pending_receipt" | null;
}

export interface RetainedRemoteSnapshot {
  hub_id: string;
  hub_name: string;
  device_id: string;
  frozen: boolean;
}

export interface RemoteBackendSnapshot {
  mode: "local" | "remote";
  generation: number;
  projection_generation?: number;
  projection_withdrawal?: { generation: number; reset: boolean } | null;
  binding_error: string | null;
  hub_id: string | null;
  hub_name: string | null;
  device_id: string | null;
  role: string | null;
  channel: RemoteChannel | null;
  frozen: boolean;
  has_relay: boolean;
  direct_origin: string | null;
  agent_needs_direct?: boolean;
  import: HistoryImportSnapshot | null;
  local_backup: LocalBackupSnapshot | null;
  retained: RetainedRemoteSnapshot[];
  recovery?: "switch" | "repair" | "return" | null;
  prepared?: CheckedTarget | null;
  can_cancel_repair?: boolean;
  awaiting_pairing?: boolean;
  switching?: boolean;
  unfinished_pairing?: boolean;
}

export interface ParsedInvitation {
  hub_id: string;
  hub_name: string;
  hub_pk: string;
  addrs: string[];
  expires_at: string;
  role: string;
  has_relay: boolean;
}

export type PairedChannel = { direct: { origin: string } } | "relay";

export interface CheckedTarget {
  hub_id: string;
  hub_name: string;
  device_id: string;
  role: string;
  channel: PairedChannel;
  repairing: boolean;
}

export interface PairedDeviceWarning {
  id: string;
  name: string;
  platform: string;
}

export interface SwitchPreview {
  total: number;
  private_count: number;
  backup_path: string;
  paired_devices: PairedDeviceWarning[];
}

/** One entry of `GET /v1/audit`: a lookup or a change by an AI tool. */
export interface AuditRead {
  id: string;
  at: string;
  tool: string;
  kind: string;
  args: { q?: string; event?: string; level?: string; target_kind?: string; snapshot_state?: string; record_result_count?: number; approximate_result_ids?: string[] };
  result_ids: string[];
  ok: boolean | 0 | 1;
}

export interface SecurityEvent {
  id: string;
  at: string;
  action: "pair.complete" | "device.role_change" | "key.set" | string;
}

export interface ExtensionSource extends SourceRun {
  id: string;
  name: string;
  description?: string;
  origin?: "local" | "git";
  enabled: boolean;
}

export interface MacSourceState {
  title: string;
  enabled: boolean;
  running: boolean;
  summary: string;
  attention: boolean;
  ran: boolean;
  canRun: boolean;
  note?: string;
  result?: string;
  permission?: string;
  time?: string;
}

export interface StatusSnapshot {
  macSources?: Record<string, MacSourceState>;
  macWeChatNote?: string;
  maintenance?: Record<string, { running: boolean; text: string }>;
  capture?: {
    title: string; detail?: string; recording: boolean; settled: boolean;
    listening: boolean; attention: boolean; needsScreenAccess: boolean;
  };
  initialHistoryChoice?: boolean;
  firstSpeechModelDownload?: boolean;
  newAppearanceDefault?: boolean;
  sourceDevice?: string | null;
  screenExclusionsBlocked?: boolean;
  lang: string;
  paused: boolean;
  pausedUntil?: string | null;
  pauseSaveWarning?: string | null;
  hub: { state: "starting" | "running" } | { state: "failed"; message: string };
  remote?: RemoteBackendSnapshot;
  settings: { agentSessions: boolean; browser: boolean; screen: boolean; ocr: boolean; audio: boolean; wechat: boolean; wechatAdded: boolean };
  agentSessions: SourceRun;
  browser: SourceRun;
  screen: ScreenRun;
  delivery: { waiting: number; issue?: SaveIssue | null };
  deliveryProblem?: string | null;
  audio: AudioRun;
  wechat: WeChatRun;
  extensionSources?: { available: boolean; items: ExtensionSource[]; canDelete?: boolean };
}
export interface DecisionHistoryOriginalPage {
  id: string;
  text: string;
  next_offset: number | null;
}

export type DecisionHistoryEvidence =
  | ({ kind: "record" } & DecisionHistoryOriginalPage)
  | { kind: "quote" | "proposal" | "confirmation"; text: string };

export interface DecisionHistorySide {
  text?: string | null;
  at: string;
  evidence: DecisionHistoryEvidence[];
}

export interface DecisionHistory {
  previous: DecisionHistorySide & { text: string };
  current: DecisionHistorySide;
  reason?: string;
}
