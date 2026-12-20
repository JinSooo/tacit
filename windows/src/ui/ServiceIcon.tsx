import { GlobeIcon } from "@phosphor-icons/react";

const files: Record<string, string> = {
  dashscope: "qwen", ark: "volcengine", bigmodel: "zhipu", siliconflow: "siliconcloud", qianfan: "baiducloud",
  "claude-code": "claudecode", "claude-cli": "claudecode", "claude-desktop": "claude", "codex-cli": "codex",
  "qwen-code": "qwen", "kimi-cli": "kimi", "deepseek-harness": "deepseek",
};
const monochrome = new Set(["anthropic", "kimi", "openrouter", "bigmodel", "ark", "siliconflow", "hunyuan", "qianfan", "stepfun",
  "kimi-cli", "qoder", "opencode", "copilot-cli", "cursor", "droid", "t3-code"]);
const available = new Set(["anthropic", "antigravity", "baiducloud", "claude", "claudecode", "codebuddy", "codex", "copilot-cli", "cursor",
  "deepseek", "doubaowork", "droid", "gemini-cli", "hunyuan", "kimi", "minimax", "opencode", "openrouter", "qoder", "qwen", "qwenwork",
  "siliconcloud", "stepfun", "t3-code", "trae", "volcengine", "vscode-copilot", "workbuddy", "zhipu"]);

/** Artwork of model services and AI tools. See assets/logos/NOTICE for sources and licensing. */
export function ServiceIcon({ id, size = 22 }: { id: string; size?: number }) {
  const file = files[id] ?? id;
  if (!available.has(file)) return <GlobeIcon size={size} aria-hidden />;
  const url = file === "doubaowork" ? new URL("../assets/logos/doubaowork.png", import.meta.url).href
    : new URL(`../assets/logos/${file}.svg`, import.meta.url).href;
  return <span className="service-icon" data-service={id} data-monochrome={monochrome.has(id)} style={{ width: size, height: size }} aria-hidden>
    <img src={url} alt="" /><span style={{ maskImage: `url("${url}")` }} />
  </span>;
}
