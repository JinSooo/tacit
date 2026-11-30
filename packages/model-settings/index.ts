/** Wire values accepted by the model settings API. */
export const TIERS = ["minute", "hour", "day"] as const;
export type Tier = typeof TIERS[number];

export const KEY_PROVIDERS = ["anthropic", "openai-compatible"] as const;
export type KeyProvider = typeof KEY_PROVIDERS[number];
export const PROVIDERS = ["claude-cli", "codex-cli", ...KEY_PROVIDERS] as const;
export type Provider = typeof PROVIDERS[number];

export const REASONING_EFFORTS = ["none", "low", "medium", "high"] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];
export interface ModelConfig { provider: Provider; model: string; base_url?: string; reasoning_effort?: ReasoningEffort }

/** 只表示连接地址在本机，不表示模型没有转发到云端。 */
export function isLoopback(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  try {
    const url = new URL(baseURL), host = url.hostname;
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
      && (host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host));
  } catch { return false; }
}
