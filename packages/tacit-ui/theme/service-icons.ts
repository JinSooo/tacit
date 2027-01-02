const serviceIds: Record<string, string> = {
  dashscope: "qwen",
  ark: "volcengine",
  bigmodel: "zhipu",
  siliconflow: "siliconcloud",
  qianfan: "baiducloud",
  "claude-code": "claudecode",
  "claude-cli": "claudecode",
  "claude-desktop": "claude",
  "codex-cli": "codex",
  "qwen-code": "qwen",
  "kimi-cli": "kimi",
  "deepseek-harness": "deepseek",
};
const mono = new Set([
  "anthropic",
  "kimi",
  "openrouter",
  "bigmodel",
  "ark",
  "siliconflow",
  "hunyuan",
  "qianfan",
  "stepfun",
  "kimi-cli",
  "qoder",
  "opencode",
  "copilot-cli",
  "cursor",
  "droid",
  "t3-code",
  "zed",
  "windows-terminal",
  "qq",
  "webex",
]);
export function serviceFile(id: string) {
  return serviceIds[id] ?? id;
}

export function serviceTint(id: string, dark: boolean, ink: string) {
  if (mono.has(id)) return ink;
  if (dark && serviceFile(id) === "qwen") return "#889DFF";
  return undefined;
}
