/** Wire values accepted by the model settings API. */
export const TIERS = ["minute", "hour", "day"] as const;
export type Tier = typeof TIERS[number];

export const KEY_PROVIDERS = ["anthropic", "openai-compatible"] as const;
export type KeyProvider = typeof KEY_PROVIDERS[number];
export const PROVIDERS = ["claude-cli", "codex-cli", ...KEY_PROVIDERS] as const;
export type Provider = typeof PROVIDERS[number];

/** 换到一个提供商时先填上的模型。OpenAI 兼容接口背后可以是任何服务，没有默认。 */
export const DEFAULT_MODELS: Partial<Record<Provider, Record<Tier, string>>> = {
  "claude-cli": { minute: "haiku", hour: "sonnet", day: "sonnet" },
  "codex-cli": { minute: "gpt-6-luna", hour: "gpt-6-luna", day: "gpt-6-luna" },
  anthropic: { minute: "claude-haiku-5-5", hour: "claude-sonnet-5-5", day: "claude-sonnet-5-5" },
};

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
