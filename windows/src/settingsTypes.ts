import type { OpenAIPreset } from "../../packages/model-settings/openai-presets";
import type { AgentState, BackendStatus } from "./backendTypes";
import type { Lang } from "./i18n";

export type RecordingPauseAction = "hour" | "tomorrow" | "resume" | "retry_save";

export type LanguagePreference = "auto" | Lang;
export interface LocalSettings { loginInstalled?: boolean; loginMixed?: boolean; version: string; port: number; language: LanguagePreference; updaterConfigured?: boolean }
export type UpdateCheck = { status: "not_configured" | "current" | "available" | "unreachable"; version?: string };

export const tiers = ["minute", "hour", "day"] as const;
export type Tier = typeof tiers[number];
export type KeyProvider = "anthropic" | "openai-compatible";
export type Provider = KeyProvider | "claude-cli" | "codex-cli";
export interface ModelConfig {
  provider: Provider;
  model: string;
  base_url?: string;
  reasoning_effort?: "none" | "low" | "medium" | "high";
}
export type ModelTask = Tier | "vision";
export type ModelTiers = Record<Tier, ModelConfig> & { vision?: ModelConfig };
export type ModelPreset = Omit<OpenAIPreset, "request_rules">;
export interface SavedModelKey { provider: KeyProvider; base_url: string; slot: string; set: boolean | null }
export interface ModelSettings {
  tiers: ModelTiers | null;
  config_error: string | null;
  revision?: string | null;
  model_keys?: SavedModelKey[];
  openai_presets?: ModelPreset[];
  tier_info?: Partial<Record<ModelTask, { label: string; description: string }>>;
  keys: Record<KeyProvider, boolean | null>;
  /** `models` is what to fill in when switching to this provider; older backends and compatible APIs have none. */
  providers: { id: Provider; label: string; needs_key: boolean; base_url: boolean; models?: Record<Tier, string> }[];
  last_failure_detail: Partial<Record<Tier, string | null>>;
  /** When each tier's saved configuration last passed a connection test. */
  tested_at?: Partial<Record<Tier, string | null>>;
}
export interface ModelTest { ok: boolean; ms?: number; error: string | null; detail: string | null }
export interface TimelineSettings {
  timeline_polish: "after_segment" | "hourly" | "nightly";
  daily_token_limit: number | null;
}
export interface ModelUsage {
  days_with_usage: number;
  average_daily_tokens: number | null;
  average_daily_timeline_tokens: number | null;
  today_tokens: number;
}
export interface GeneralSettings extends TimelineSettings {
  model_usage: ModelUsage;
  ranges: { daily_token_limit: [number, number] };
}
export interface ServiceStatus extends BackendStatus {
  timezone?: { current: string };
  listen?: { host: string; port: number | null };
  records?: { total: number; by_source?: { source: string; count: number; last_received: string | null }[] };
  database?: { bytes: number | null };
  llm_today?: { used_tokens: number; token_limit: number | null };
  hub?: { started_at: string; bun: string | null };
  distill: BackendStatus["distill"] & {
    last_error?: { at: string; tier: Tier | null; error: string; recovered: boolean; tier_last_ok_at?: string | null } | null;
    enabled_at?: string | null;
    cooldown?: { kind?: string | null; until: string } | null;
  };
  agent_reads_today?: number;
}
/** Editors that add an MCP server from a link. */
export type AgentInstaller = "trae" | "vscode";
export interface AgentSettings { tools: AgentState[]; other_mcp: { command: string; args: string[] } }

export interface RelayUsage {
  day: string;
  requests: number;
  by_kind: Record<string, number>;
  limited_at: string | null;
  requests_before_limit: number | null;
}

export interface RelaySpaceStatus {
  url: string | null;
  connected: boolean;
  last_fetch_at: string | null;
  paused_until?: string | null;
  used_bytes: number | null;
  unprocessable: number;
  devices: { device: string; pending: number }[];
  retire_at?: string | null;
}

export interface RelaySettings extends RelaySpaceStatus {
  mode: "off" | "custom";
  sync?: boolean;
  sync_pending?: boolean;
  usage: RelayUsage | null;
  retiring: RelaySpaceStatus[];
}

export interface RelayTestResult {
  tacit_relay: number;
  tacit_sync: number;
  limits: { space_bytes: number; message_bytes: number; retention_days: number };
}

export type DeviceRole = "collect" | "view" | "admin" | "agent";

export interface LibraryBackup {
  target: "off" | "folder" | "drive" | "cloud";
  last?: string;
  problem?: boolean;
}

export interface DeviceInfo {
  main_computer?: boolean;
  drive_backup?: {
    selection: string;
    join?: { slot: string; file: string; last?: string; bytes?: number; recordings?: number; pending?: number };
  };
  backup_records?: number;
  phone_backup?: {
    mode: "off" | "text" | "audio" | "unknown";
    last?: string;
    observed: string;
    has_audio?: boolean;
    problem?: boolean;
  };
  id: string;
  name: string;
  platform: "mac" | "windows" | "android" | "watch" | "agent" | string;
  paired_at: string;
  last_seen: string;
  records: number;
  pending_changes: number;
  role: DeviceRole;
  manage_shared?: boolean;
  update_required?: boolean;
}

export interface DeviceSettings {
  library_backup?: LibraryBackup;
  hub_id: string | null;
  lan: { open: boolean; port: number | null; addrs: string[] };
  pairing: { expires_at: string; role: DeviceRole } | null;
  current_device_id: string | null;
  devices: DeviceInfo[];
}

export interface DeviceInvitation {
  uri: string;
  expires_at: string;
}

export type OpenAuditTarget = (kind: "task" | "project" | "record", id: string) => Promise<void>;
