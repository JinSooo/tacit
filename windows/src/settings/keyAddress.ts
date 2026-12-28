import { isLoopback } from "../../../packages/model-settings";
import type { ModelConfig } from "../settingsTypes";

export function keyAddress(config: ModelConfig) {
  const { provider, base_url } = config;
  if (provider !== "openai-compatible" && provider !== "anthropic") return;
  if (isLoopback(base_url) || /[\\{}\s?#]/.test(base_url ?? "")) return;
  const anthropic = provider === "anthropic";
  try {
    const url = new URL(base_url ?? (anthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1"));
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
    return url.href.replace(/\/+$/, "").replace(anthropic ? /\/messages$/ : /\/chat\/completions$/, "");
  } catch { return; }
}
