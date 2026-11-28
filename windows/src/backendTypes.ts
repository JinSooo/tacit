// Wire projections from hub/src/distill/store.ts and hub/src/distill/day-review.ts.
// Importing those .ts sources pulls the Bun/Node service into the standalone WebView type check.
export interface Project {
  id: string;
  name: string;
  brief?: string | null;
  last_ms?: number | null;
}

export interface Pending {
  id: string;
  kind: "project" | "merge" | "voice";
  payload: Record<string, unknown>;
}

export interface SourceApp {
  source: string;
  app?: string | null;
}

export interface TimelineItem {
  id: string;
  title: string;
  description?: string;
  excerpt?: string;
  title_kind?: "conversation";
  t_start: string;
  t_end: string;
  active_seconds: number;
  sources: string[];
  apps?: SourceApp[];
  record_ids?: string[];
  project_id?: string | null;
  thread_id?: string;
}

export interface DayView {
  date: string;
  detail: {
    summary?: string | null;
    cutoff?: string | null;
    items?: TimelineItem[];
  } | null;
  drafts?: TimelineItem[];
  failed?: boolean;
  needs_regen?: number;
}

// GET /v1/records/:id (hub/src/server.ts, StoredRecord in hub/src/db.ts).
export interface HistoryRecord {
  id: string;
  source: string;
  title: string;
  body: string;
  t_start: string;
  t_end?: string | null;
  context?: { app?: string | null; window?: string | null; url?: string | null; extra?: Record<string, unknown> } | null;
}

// hub/src/distill/requests.ts, hub/src/status.ts and hub/src/agents-install.ts.
export interface DistillRequest {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  kind: "round" | "backfill" | "regen_days";
  from?: string;
  to?: string;
}

export interface BackendStatus {
  distill: {
    config_error: string | null;
    last_ok_at: string | null;
    requests: {
      recent: { kind: DistillRequest["kind"]; status: DistillRequest["status"]; date_from: string | null; date_to: string | null }[];
    };
  };
}

export interface AgentState {
  id: string;
  label: string;
  installed: boolean;
  connected: boolean;
}

export type Source = "agent-sessions" | "browser" | "screen";

export interface SourceRun {
  running: boolean;
  lastRunAt?: string | null;
  accepted?: number | null;
  warning?: string | null;
  error?: string | null;
}

export interface ScreenRun {
  lastRunAt?: string | null;
  acceptedTotal: number;
  outboxFiles: number;
  lastError?: string | null;
}

// Tauri get_status, windows/src-tauri/src/{lib,window}.rs.
export interface StatusSnapshot {
  lang: string;
  paused: boolean;
  hub: { state: "starting" | "running" } | { state: "failed"; message: string };
  settings: { agentSessions: boolean; browser: boolean; screen: boolean };
  agentSessions: SourceRun;
  browser: SourceRun;
  screen: ScreenRun;
}
