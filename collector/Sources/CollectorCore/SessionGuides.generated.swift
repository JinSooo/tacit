// Generated from packages/record/session-guides.json. Regenerate with bun packages/record/generate-agent-tools.ts.

extension AgentTools {
  static let sessionGuides: [String: (zh: String, en: String, keywords: String)] = [
    "claude-code": ("记录 Claude Code 主会话里的提问和最终回复。普通 Claude 聊天和子任务不在范围内。", "Saves your prompts and final replies in the main Claude Code session. Regular Claude chats and subtasks are excluded.", "Anthropic 编程"),
    "codex": ("记录 Codex 主会话里的提问和最终回复。跳过过程说明、子任务和自动审批。普通 ChatGPT 聊天不在范围内。", "Saves your prompts and final replies in Codex. Skips progress updates, subtasks and automated approvals. Regular ChatGPT chats are separate.", "OpenAI 编程"),
    "antigravity": ("记录 Antigravity 和 Antigravity CLI 在本机保存的主会话问答。", "Saves prompts and replies from main sessions stored on this computer by Antigravity and its CLI.", "Google agy 编程 CLI"),
    "t3-code": ("记录 T3 Code 本机主线程里的其他模型对话。Claude Code 和 Codex 由各自的开关控制。", "Saves main threads from other providers in T3 Code on this computer. Claude Code and Codex use their own switches.", "编程"),
    "opencode": ("记录 OpenCode 本机会话中的提问和回复。", "Saves prompts and replies from OpenCode sessions stored on this computer.", "编程"),
    "codebuddy": ("记录 CodeBuddy Code 在本机留下的问答。编辑器内的聊天可能读不到。", "Saves local CodeBuddy Code prompts and replies. Chats inside the editor may be unavailable.", "腾讯 Tencent 编程 CLI"),
    "workbuddy": ("记录这台电脑上任务主对话里的提问和已完成的回复。跳过子任务、工具输出和压缩摘要。", "Saves your prompts and completed replies in each main task on this computer. Skips subtasks, tool output and condensed summaries.", "腾讯 Tencent 办公 任务"),
    "copilot-cli": ("记录 GitHub Copilot 命令行会话。编辑器里的聊天由 VS Code Copilot Chat 单独记录。", "Saves GitHub Copilot command-line conversations. VS Code Copilot Chat has its own switch for editor chats.", "GitHub 命令行 编程"),
    "droid": ("记录 Factory Droid 在这台电脑上保存的会话问答。", "Saves prompts and replies from Factory Droid sessions stored on this computer.", "Factory 编程"),
    "qwen-code": ("记录千问命令行编程工具的本机会话。千问办公有独立开关。", "Saves local Qwen Code command-line sessions. Qwen Work has its own switch.", "阿里 千问 编程 CLI 命令行"),
    "gemini-cli": ("记录 Gemini 命令行里的问答，跳过自动生成的启动说明。", "Saves Gemini command-line prompts and replies. Skips automatically generated startup context.", "Google 谷歌 命令行 编程"),
    "qwenwork": ("从千问办公本机会话和旧版项目记录里找回问答，合并能确认是同一条的消息。Qwen Code 单独记录。", "Reads local Qwen Work chats and older project history, skipping verified copies of the same message. Qwen Code is separate.", "阿里 Qwen Work"),
    "doubaowork": ("只记录本机缓存里有说话人、时间和正文的消息。只有标题的会话无法补录。", "Saves cached messages only when the speaker, time and text are available locally. A title alone cannot restore a chat.", "字节 跳动 Doubao Work 办公"),
    "trae": ("只记录桌面版留在本机的明文问答。加密会话无法读取。", "Saves readable text from the desktop app. Encrypted sessions are unavailable.", "字节 跳动 编程 编辑器"),
    "cursor": ("记录编辑器当前会话分支里的问答，跳过子任务和还没写完的回复。", "Saves prompts and replies from the current conversation branch in Cursor. Skips subtasks and unfinished replies.", "编程 编辑器"),
    "vscode-copilot": ("记录 VS Code 里保存在本机的 Copilot 聊天。命令行会话由 Copilot CLI 单独记录。", "Saves local Copilot chats in VS Code. Command-line conversations use the Copilot CLI switch.", "GitHub Microsoft Visual Studio Code 编程 编辑器"),
  ]
}
