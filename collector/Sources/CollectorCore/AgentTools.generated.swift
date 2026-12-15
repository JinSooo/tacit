// Generated from packages/record/agent-tools.ts. Regenerate with bun packages/record/generate-agent-tools.ts.

extension AgentTools {
  static let entries: [Tool] = [
    Tool(id: "claude-code", source: "claude_code.session", label: "Claude Code", bundle: "com.anthropic.claudefordesktop", symbol: "asterisk", alias: "claude", substitute: nil),
    Tool(id: "codex", source: "codex.session", label: "Codex", bundle: "com.openai.codex", symbol: "open-ai-logo", alias: nil, substitute: "com.openai.chat"),
    Tool(id: "antigravity", source: "antigravity.session", label: "Antigravity", bundle: "com.google.antigravity", symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "t3-code", source: "t3_code.session", label: "T3 Code", bundle: "com.t3tools.t3code", symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "opencode", source: "opencode.session", label: "OpenCode", bundle: "ai.opencode.desktop", symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "codebuddy", source: "codebuddy.session", label: "CodeBuddy", bundle: nil, symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "workbuddy", source: "workbuddy.session", label: "WorkBuddy", bundle: "com.tencent.workbuddy.mac", symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "copilot-cli", source: "copilot_cli.session", label: "Copilot CLI", bundle: nil, symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "droid", source: "droid.session", label: "Droid", bundle: nil, symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "qwen-code", source: "qwen_code.session", label: "Qwen Code", bundle: nil, symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "gemini-cli", source: "gemini_cli.session", label: "Gemini CLI", bundle: nil, symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "kimi-cli", source: nil, label: "Kimi Code", bundle: nil, symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "qoder", source: nil, label: "Qoder CLI", bundle: nil, symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "deepseek-harness", source: nil, label: "DeepSeek Harness", bundle: nil, symbol: "terminal-window", alias: nil, substitute: nil),
    Tool(id: "qwenwork", source: "qwenwork.session", label: "千问办公", bundle: "cn.qwenwork.desktop.mac", symbol: "file-text", alias: "qwenworkcn", substitute: nil),
    Tool(id: "doubaowork", source: "doubaowork.session", label: "豆包工作", bundle: "com.work.pc.doubao", symbol: "chat-circle-dots", alias: nil, substitute: nil),
    Tool(id: "trae", source: "trae.session", label: "TRAE", bundle: "cn.trae.app", symbol: "code", alias: "trae cn", substitute: nil),
    Tool(id: "cursor", source: "cursor.session", label: "Cursor", bundle: "com.todesktop.230313mzl4w4u92", symbol: "code", alias: nil, substitute: nil),
    Tool(id: "vscode-copilot", source: "vscode_copilot.session", label: "VS Code Copilot Chat", bundle: "com.microsoft.VSCode", symbol: "code", alias: nil, substitute: nil),
    Tool(id: "claude-desktop", source: nil, label: "Claude Desktop", bundle: "com.anthropic.claudefordesktop", symbol: "asterisk", alias: nil, substitute: nil),
  ]
}
