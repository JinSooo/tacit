import catalog from "./openai-presets.json";
import { TIERS, type Tier } from "./index.ts";

interface RequestRule {
  model_pattern: string;
  parameters: Readonly<Record<string, unknown>>;
  omit: readonly string[];
  omit_response_format: boolean;
}

export interface OpenAIPreset {
  id: string;
  label: string;
  label_en: string;
  base_url: string;
  models: Readonly<Record<Tier, string>>;
  alternate_models: readonly string[];
  key_url: string;
  supports_models: boolean;
  workspace_placeholder?: string;
  request_rules: readonly RequestRule[];
}

export const OPENAI_PRESETS: readonly OpenAIPreset[] = catalog;

function url(value: string | undefined): URL | null {
  if (!value) return null;
  try { return new URL(value); } catch { return null; }
}

function basePath(path: string): string {
  return path.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
}

function matchesHost(preset: OpenAIPreset, host: string): boolean {
  if (!preset.workspace_placeholder) return url(preset.base_url)?.hostname === host;
  const suffix = url(preset.base_url.replace(preset.workspace_placeholder, "workspace"))!.hostname.slice("workspace".length);
  return host.endsWith(suffix) && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host.slice(0, -suffix.length));
}

export function hasWorkspacePlaceholder(baseURL: string): boolean {
  return OPENAI_PRESETS.some(preset => preset.workspace_placeholder && baseURL.includes(preset.workspace_placeholder));
}

export function openAIPreset(baseURL: string | undefined): OpenAIPreset | undefined {
  const address = url(baseURL);
  if (!address || address.protocol !== "https:" || address.username || address.password || address.port || address.search || address.hash) return;
  return OPENAI_PRESETS.find(preset => {
    const template = preset.workspace_placeholder ? preset.base_url.replace(preset.workspace_placeholder, "workspace") : preset.base_url;
    return matchesHost(preset, address.hostname) && basePath(address.pathname) === basePath(url(template)!.pathname);
  });
}

export function openAIRequestRule(baseURL: string | undefined, model: string): RequestRule | undefined {
  const host = url(baseURL)?.hostname;
  return host ? OPENAI_PRESETS.find(preset => matchesHost(preset, host))?.request_rules
    .find(rule => new RegExp(rule.model_pattern, "i").test(model)) : undefined;
}

export function recommendedModels(preset: OpenAIPreset, available: readonly string[] = []): string[] {
  return [...new Set([...TIERS.map(tier => preset.models[tier]), ...preset.alternate_models, ...available])];
}
