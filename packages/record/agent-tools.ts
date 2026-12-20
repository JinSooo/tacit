interface AgentTool {
  id: string;
  source?: string;
  executables?: readonly string[];
  label: string;
  macBundle?: string;
  windowsExecutables?: readonly string[];
  androidPackage?: string;
  symbol?: string;
  macAlias?: string;
  macSubstitute?: string;
}

/** Tool IDs used in audit and context.app. Only entries with a source accept session records. */
export const AGENT_TOOLS: readonly AgentTool[] = [
  { id: "claude-code", windowsExecutables: ["claude.exe"], executables: ["claude"], source: "claude_code.session", label: "Claude Code", macBundle: "com.anthropic.claudefordesktop", androidPackage: "com.anthropic.claude", symbol: "asterisk", macAlias: "claude" },
  { id: "codex", windowsExecutables: ["codex.exe"], executables: ["codex"], source: "codex.session", label: "Codex", macBundle: "com.openai.codex", androidPackage: "com.openai.chatgpt", symbol: "open-ai-logo", macSubstitute: "com.openai.chat" },
  { id: "antigravity", windowsExecutables: ["antigravity.exe"], executables: ["agy"], source: "antigravity.session", label: "Antigravity", macBundle: "com.google.antigravity" },
  { id: "t3-code", windowsExecutables: ["t3 code.exe", "t3 code (nightly).exe"], source: "t3_code.session", label: "T3 Code", macBundle: "com.t3tools.t3code" },
  { id: "opencode", windowsExecutables: ["opencode.exe"], source: "opencode.session", label: "OpenCode", macBundle: "ai.opencode.desktop" },
  { id: "codebuddy", executables: ["codebuddy", "cbc"], source: "codebuddy.session", label: "CodeBuddy" },
  { id: "workbuddy", windowsExecutables: ["workbuddy.exe"], source: "workbuddy.session", label: "WorkBuddy", macBundle: "com.tencent.workbuddy.mac" },
  { id: "copilot-cli", source: "copilot_cli.session", label: "Copilot CLI" },
  { id: "droid", source: "droid.session", label: "Droid" },
  { id: "qwen-code", executables: ["qwen"], source: "qwen_code.session", label: "Qwen Code" },
  { id: "gemini-cli", source: "gemini_cli.session", label: "Gemini CLI" },
  { id: "kimi-cli", executables: ["kimi"], label: "Kimi Code" },
  { id: "qoder", executables: ["qodercli", "qoderclicn"], label: "Qoder CLI" },
  { id: "deepseek-harness", executables: ["dsh"], label: "DeepSeek Harness" },
  { id: "qwenwork", windowsExecutables: ["qwenwork.exe"], source: "qwenwork.session", label: "千问办公", symbol: "file-text", macBundle: "cn.qwenwork.desktop.mac", macAlias: "qwenworkcn" },
  { id: "doubaowork", windowsExecutables: ["doubaowork.exe"], source: "doubaowork.session", label: "豆包工作", symbol: "chat-circle-dots", macBundle: "com.work.pc.doubao" },
  { id: "trae", source: "trae.session", label: "TRAE", symbol: "code", macBundle: "cn.trae.app", macAlias: "trae cn" },
  { id: "cursor", windowsExecutables: ["cursor.exe"], source: "cursor.session", label: "Cursor", symbol: "code", macBundle: "com.todesktop.230313mzl4w4u92" },
  { id: "vscode-copilot", windowsExecutables: ["code.exe"], source: "vscode_copilot.session", label: "VS Code Copilot Chat", symbol: "code", macBundle: "com.microsoft.VSCode" },
  { id: "claude-desktop", windowsExecutables: ["claude.exe"], label: "Claude Desktop", macBundle: "com.anthropic.claudefordesktop", symbol: "asterisk" },
];

export const AGENT_SESSIONS = AGENT_TOOLS.flatMap(tool => tool.source ? [{ ...tool, source: tool.source }] : []);
export const AGENT_SESSION_SOURCES: ReadonlySet<string> = new Set(AGENT_SESSIONS.map(tool => tool.source));
export const AGENT_SESSION_NAMES: Readonly<Record<string, string>> =
  Object.fromEntries(AGENT_SESSIONS.map(({ source, label }) => [source, label]));
