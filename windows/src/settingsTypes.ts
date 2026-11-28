import type { AgentState, BackendStatus } from "./backendTypes";
import type { Lang } from "./i18n";

export type LanguagePreference = "auto" | Lang;
export interface LocalSettings { version: string; port: number; language: LanguagePreference }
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
export type ModelTiers = Record<Tier, ModelConfig>;
export interface ModelSettings {
  tiers: ModelTiers | null;
  config_error: string | null;
  keys: Record<KeyProvider, boolean | null>;
  providers: { id: Provider; label: string; needs_key: boolean; base_url: boolean }[];
  last_failure_detail: Partial<Record<Tier, string | null>>;
  /** When each tier's saved configuration last passed a connection test. */
  tested_at?: Partial<Record<Tier, string | null>>;
}
export interface ModelTest { ok: boolean; ms?: number; error: string | null; detail: string | null }
export interface TimelineSettings {
  timeline_polish: "after_segment" | "hourly" | "nightly";
  timeline_overview: "hourly" | "every_3h" | "nightly";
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
  listen?: { host: string; port: number | null };
  records?: { total: number; by_source?: { source: string; count: number; last_received: string | null }[] };
  database?: { bytes: number | null };
  llm_today?: { used_tokens: number; token_limit: number | null };
  hub?: { started_at: string; bun: string | null };
  distill: BackendStatus["distill"] & {
    last_error?: { at: string; tier: Tier | null; error: string; recovered: boolean; tier_last_ok_at?: string | null } | null;
    enabled_at?: string | null;
  };
}
export interface AgentSettings { tools: AgentState[]; other_mcp: { command: string; args: string[] } }

export type OpenAuditTarget = (kind: "task" | "project" | "record", id: string) => Promise<void>;
