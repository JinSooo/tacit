# Agent 会话插件

```sh
bun plugins/agent-sessions/main.ts --device mac [--state /path/state.json] [--since 2026-11-01T00:00:00+08:00]
```

stdout 按契约输出 record，最后输出 checkpoint。state 文件只读，由 runner 在接收成功后保存。

| 工具 | 默认读取目录 | 根目录覆盖 | 记录来源 |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/projects/` | `RA_CLAUDE_DIR`（默认 `~/.claude`） | `claude_code.session` |
| Codex | `~/.codex/sessions/`、`~/.codex/archived_sessions/` | `RA_CODEX_DIR`（默认 `~/.codex`） | `codex.session` |
| T3 Code（Mac） | `~/.t3/userdata/statev2.sqlite` | — | `t3_code.session` |
| Antigravity 桌面、CLI、IDE | `~/.gemini/antigravity-cli/conversations/<会话 ID>.db`，以及 `~/.gemini/antigravity{,-cli,-ide}/brain/` 下的转录 | `RA_ANTIGRAVITY_DIR`（默认 `~/.gemini`） | `antigravity.session` |
| Factory Droid | `~/.factory/sessions/<项目>/<会话 ID>.jsonl`（也读平铺及 `btw/` 会话） | `RA_FACTORY_DIR`，其次 `FACTORY_HOME_OVERRIDE/.factory` | `droid.session` |
| GitHub Copilot CLI | `~/.copilot/session-state/<会话 ID>/events.jsonl`，从同目录的 `workspace.yaml` 取 `cwd`，缺失时用 `git_root` | `RA_COPILOT_DIR`，其次 `COPILOT_HOME` | `copilot_cli.session` |
| CodeBuddy Code | `~/.codebuddy/projects/<项目>/<会话 ID>.jsonl` | `RA_CODEBUDDY_DIR`，其次 `CODEBUDDY_CONFIG_DIR` | `codebuddy.session` |
| WorkBuddy | `~/.workbuddy/projects/<项目>/<会话 ID>.jsonl` | `RA_WORKBUDDY_DIR` | `workbuddy.session` |
| Gemini CLI | `~/.gemini/tmp/<项目>/chats/session-*.jsonl` | `RA_GEMINI_DIR`；`GEMINI_CLI_HOME` 覆盖主目录 | `gemini_cli.session` |
| Qwen Code | `~/.qwen/projects/<项目>/chats/<会话 ID>.jsonl` | `RA_QWEN_DIR`、`QWEN_RUNTIME_DIR`、`QWEN_HOME` | `qwen_code.session` |
| OpenCode（v1.2.0 起） | `~/.local/share/opencode/opencode.db` | `RA_OPENCODE_DIR`、`OPENCODE_DB`、`OPENCODE_DATA_DIR`、`XDG_DATA_HOME` | `opencode.session` |
| 千问办公（Mac） | `QwenWorkCN/data/agents.db`，缺失时检查 `~/.qwenworkcn/.harness/<运行时>/qwenwork/qwenwork.db` 和 `~/.qwenworkcn/projects/` | `RA_QWENWORK_DIR`，引擎目录也认 `QWENWORK_HOME` | `qwenwork.session` |
| 豆包工作（Mac） | `DoubaoWork/{Default,Profile N}/IndexedDB/chrome_doubaowork-{chat,launcher}_0.indexeddb.leveldb` | `RA_DOUBAOWORK_DIR` | `doubaowork.session` |
| TRAE（Mac） | `{Trae CN,Trae}/User/{globalStorage,workspaceStorage/<项目>}/state.vscdb` | `RA_TRAE_DIR` | `trae.session` |
| Cursor（Mac） | `Cursor/User/globalStorage/state.vscdb` | `RA_CURSOR_DIR` | `cursor.session` |
| VS Code Copilot Chat（Mac） | `{Code,Code - Insiders}/User/{workspaceStorage/<项目>/chatSessions,globalStorage/emptyWindowChatSessions}/` | `RA_VSCODE_DIR` | `vscode_copilot.session` |

表中 Mac 的相对路径从 `~/Library/Application Support/` 算起，覆盖目录指向对应应用的数据目录。千问办公优先读桌面库，避免把同一条消息从引擎里再记一次。Cursor 只读当前分支，VS Code 只读能确认由 Copilot 处理的问答。豆包工作和 TRAE 仅采有说话人、时间和正文的本地明文消息，跳过加密库及仅有标题的任务。各版本的验证方式和已知限制见[覆盖清单](../../docs/ai-session-coverage.md)。

Claude Code 和 Codex 读取 JSONL 及 Zstandard 压缩归档。Antigravity CLI 只读打开 SQLite，会话库或 WAL 有变化时读取用户输入和每轮最后一条可见回复。有同一会话 ID 的 SQLite 和 JSONL 时优先读 SQLite。其余 Antigravity 会话读取 `brain/<会话 ID>/.system_generated/logs/transcript_full.jsonl`，缺少完整转录时读取同目录的 `transcript.jsonl`。工作目录和子会话关系来自该数据目录下的 `conversation_summaries.db`（CLI 也检查 `conversations/`）。索引缺失时仍采集，工作目录留空。索引存在但读取失败时，暂停该目录的采集和待发送内容，下一轮重试。

Gemini CLI 的工作目录优先取 `~/.gemini/projects.json`，再取项目的 `.project_root` 或会话首行的 `directories[0]`。未覆盖根目录时同时扫描普通目录和 Seatbelt 沙盒的 `~/.cache/.gemini/tmp/`，同一路径只扫一次。只采 `chats/` 下的主会话，元数据更新、补丁和回退事件按非消息跳过。

Qwen Code 的工作目录取逐条记录中的 `cwd`。当 `QWEN_RUNTIME_DIR` 未设置时，运行时目录优先取设置中的 `runtimeOutputDir`，然后使用 `QWEN_HOME` 或默认目录。

OpenCode 只读查询 SQLite 的 `session`、`message` 和 `part` 表，工作目录来自 `session.directory`。按消息与内容块的更新时间推进游标；遇到未完成的消息时，游标留在它之前，回复完成后才收录。数据库锁住时保留游标，下一轮重试。频道版数据库可通过 `OPENCODE_DB` 指定，旧版 `storage/` 下的 JSON 不采集。

T3 Code 只读同步顶层会话，跳过已删除、已由 Claude Code 或 Codex 读取的会话及子任务。工作目录来自线程或项目，提供方实例记录在 `context.extra.provider`。每轮运行完成后只采最后一条非流式回复。数据库忙时保留游标，下一轮重试。

Kimi 只接查询，不读会话：逐条时刻未核实。待核对的新版主会话日志位于 `~/.kimi-code/sessions/<分桶>/<会话 ID>/agents/main/wire.jsonl`。旧版会话目录为 `~/.kimi/sessions/<工作目录哈希>/<会话 ID>/`。

- [`session-text.ts`](../../packages/record/session-text.ts) 集中列出丢弃规则及原因。只读取双方可见文字；澄清回答只保留用户答案。消息内部保留真实换行，消息之间空一行，各以 `[我] ` 或 `[AI] ` 开头。
- 首次默认按文件 mtime 和消息时间回溯七天。已有 checkpoint 时再传 `--since` 表示重新导入：该时刻之后改过的文件从头重读，只取该时刻之后的消息；八天窗口内已输出的消息靠 seen 哈希跳过，更早的会以相同 `source_ref` 再输出一次由 hub 去重；checkpoint 的 since 和重放下界不倒退。普通 JSONL 按完整行字节偏移续读，末尾未换行的半行下次再读。完整行 JSON 损坏则跳过，结束时仅向 stderr 汇总“跳过 N 行损坏数据”，不回显路径或正文。
- `json-lines.ts` 按 64 KiB 块读取并投影 JSON，只保存消息所需的字段；工具输出、图片和其他大字符串不拼接进内存。字段顺序不影响结果。可见文本字段仅保存有界前缀，超长消息在输出时附截断标记。
- `.zst` 使用 `createZstdDecompress()` 流式解压，未变化时不读，变化后重新解压并以消息摘要去重。压缩文件 offset 按解压后的字节计，允许归档最后一行不带换行。
- 同一会话在活动目录和归档目录统一去重。source_ref 的小时使用 UTC RFC3339，避免机器时区变化影响稳定键。记录时间使用共享的 `toLocalIso()`。
- 采集端每 5 分钟扫描一次。Claude Code 和 Codex 有新标记的最终回复时，输出到这条回复为止。紧随其后的下一轮即使同一毫秒开始，也保留到后面的批次。重读已收录的回复不会催发新问题。
- 没有最终回复标记的内容沿用原来的等待规则。文件三分钟未改、桶里最早一条未输出的消息已过十五分钟，或桶结束超过十分钟，就输出这一批。采集端正常运行时约 20 分钟内进入历史。历史可查和归入项目分开进行。
- Codex 日志头明确标记的子任务和自动审批会话跳过整个文件，升级前仍在这类会话桶中等待的消息也不再上传。已入库原文保留，普通会话里讨论审批照常收录。
- 同一小时后续内容用 `#2`、`#3` 接着编号。超过 150000 字符的桶按消息边界拆成多条。单条消息超限则截断，前缀和标记也计入此上限，不截断 Unicode 代理对。AI 单条回复仍保留原有的四千码点上限。拆分和关闭后的迟到追加共用桶内连续的 part 计数器。
- checkpoint v2 按小时保存 seen 哈希。八天以前、已输出且没有待处理消息的桶会清理哈希与 part 进度；消失的文件删除，无未关闭桶且八天没有活动的会话删除。保留仍在磁盘上的文件偏移、session id 和 cwd，休眠会话无需重读旧前缀即可恢复追加。
- 清理同时推进重放时间下界，已清理的历史桶不会在归档迁移或重读时复活；八天以外的旧时间戳不再作为增量重放。未输出的消息不会因哈希清理而丢失。v1 checkpoint 会自动迁移；没有时间戳的旧哈希保守保留至迁移后八天。
- 文件替换、缩短或同大小改写会去重重读；不支持保持身份且同时追加时改写先前字节的日志编辑。state 损坏、压缩流损坏或记录校验失败仍非零退出，不发 checkpoint。

## 验证

2026-12-15 在 Mac 上只读检查 Claude Code、Codex、Antigravity、T3 Code 的本机会话，四种来源都能识别提问和回复。只统计结果，不复制真实内容。

另用七个官方程序、独立临时目录、虚构问题和本地模拟模型产生会话。WorkBuddy 5.13.1 内置运行时 2.185.0、CodeBuddy Code 2.191.3、Copilot CLI 1.0.126、Droid 1.34.0、Gemini CLI 0.73.0、Qwen Code 0.30.1 和 OpenCode 1.19.6 均通过隔离数据库的问答入库和去重验证。未验证同事电脑、云端账号和所有图形界面入口。

WorkBuddy 和 CodeBuddy 兼容 ISO 时间和数字毫秒。Copilot CLI 会给主任务的提问附上父任务标识。旧进度升级后，上述三个读取器对近期文件回看一次，限最近七天且不早于原有采集下界，沿用消息去重和接收回执。Gemini CLI 的启动上下文不进入用户消息。已有入库内容不会被改写。

Mac 采集端通过 `RA_SESSION_PAUSES` 传入各来源按时间排序的关闭、恢复时刻（Unix 毫秒）。最后只有关闭时刻时，该来源不扫描、不重试。恢复后按消息时刻跳过每个关闭区间。返回的 `sessionTools` 只报告来源和扫描状态，最后保存时间由中枢按设备提供。

`bun test plugins/agent-sessions`、`bun test`、`bunx tsc --noEmit -p .`。所有 fixture 均为合成数据，覆盖过滤、关闭时机、拆桶、迟到追加、字节增量、UTF-8 半行、巨型工具输出、字段乱序、压缩流、文件替换、八天清理及恢复、v1 迁移、CLI 协议和逐条 schema 校验。T3 Code 和 Antigravity SQLite 用例覆盖只采最终回复、数据库锁、续读和格式变化。真机验证仅保留统计。
