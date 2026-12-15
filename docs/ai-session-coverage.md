# Mac 上的 AI 会话覆盖与核验

2026-12-15 · 调研与测试记录

Mac 的 AI 会话页现在有 16 个独立开关，默认都开。新增五款中，Cursor 已在本机读到真实问答。千问办公、豆包工作、TRAE 和 VS Code Copilot Chat 已用虚构问答验证入库，尚未用登录后的客户端逐一核对。豆包工作和 TRAE 能记录多少，取决于本机保存了多少可直接读取的消息。

## 常用工具清单

访问次数、开发者多选比例、手机月活的分母不同。各组单独看，不能加总推算 Tacit 覆盖了多少人。

### 国内桌面办公

[易观 2026 年 9 月访问量](https://m.analysys.cn/article/detail/20021548)和[办公智能体用户研究](https://www.analysys.cn/article/detail/20021582)都把 WorkBuddy、千问办公、豆包工作列在前三。更多产品见[浦银国际整理的图表 16](https://pdf.dfcfw.com/pdf/H3_AP202611111831632449_1.pdf?1794423578000.pdf=#page=12)。这里的访问量包含同一用户多次访问。

| 工具 | 当月访问量 | Tacit 目前能读什么 |
| --- | ---: | --- |
| WorkBuddy | 8,534 万次 | 本机项目日志，已验证 Mac 包内程序生成的问答 |
| 千问办公 | 4,655 万次 | 本机会话库和旧版项目日志，Qwen Code 是独立入口 |
| 豆包工作 | 3,039 万次 | 本机缓存里带说话人和时间的消息。有些版本只有标题 |
| TRAE | 图表第 4 | 桌面版仍保留的明文对话，无法读加密的智能体会话 |
| CodeBuddy | 图表第 5 | 已验证 CodeBuddy Code，IDE 内的聊天另需核验 |
| 商汤小浣熊、Qoder、DuMate、库库 AI、Marvis | 图表第 6 至 10 | 尚未支持 |

### 开发工具

[Stack Overflow 2026 开发者调查](https://survey.stackoverflow.co/2026/ai/data)中，12,255 人回答了过去一年用过哪些编程助手，多选。调查按产品统计，Tacit 按实际写出会话的入口判断。

| 工具 | 受访者用过 | Tacit 目前能读什么 |
| --- | ---: | --- |
| Claude Code | 65.5% | Claude Code 本地会话，未覆盖 Claude 普通聊天 |
| GitHub Copilot | 58.7% | Copilot CLI 和 VS Code Copilot Chat 分开记录 |
| OpenAI Codex | 29.5% | Codex 本地会话，未覆盖 ChatGPT 普通聊天 |
| Cursor | 25.5% | 本机编辑器当前会话分支里的问答 |
| Google Antigravity | 16.0% | 可识别的本地会话 |
| Gemini Code Assist | 14.6% | 尚未支持，Gemini CLI 有单独的读取器 |
| OpenCode | 13.6% | 本地会话数据库 |
| JetBrains AI | 12.8% | 尚未支持 |
| Windsurf、Warp、Cline、Pi | 6.5%、5.2%、4.5%、4.4% | 尚未支持 |

[VS Code 官方文档](https://code.visualstudio.com/docs/agents/run/sessions/session-history)提供会话 JSON 导出，可用来对照作者、时间和正文。自动记录使用本地会话日志，排除明确标为 CLI、云端任务、其他扩展或系统发起的消息。

### 通用聊天

- 国内移动端，[QuestMobile 2026 年三季度报告](https://www.questmobile.com.cn/research/report/2112396781593624578/)显示，9 月豆包、千问、DeepSeek 的月活用户分别为 4.19 亿、1.58 亿、1.23 亿。元宝也值得关注。手机月活无法直接推算 Mac 桌面需求。
- 全球网页端，[a16z 第七期消费级 AI 应用榜](https://a16z.com/100-gen-ai-apps-7/)按网页月访问量列出 ChatGPT、Gemini、Claude 等常用入口，另可关注 Perplexity 和 DeepSeek。
- 以上普通聊天均未接入本次会话读取。允许某个 AI 查询 Tacit、看见应用出现在时间线上，都不能证明 Tacit 读到了聊天正文。优先验证官方导出或可复核的本地记录。

## 这次实际测了哪些

只读核验使用本机已有日志，只统计是否识别到提问和回复。下表原有七款的隔离入库使用官方程序、临时用户目录、虚构问题和本地模拟模型。新增五款的隔离入库使用虚构文件或程序生成的样例。没有把个人对话复制到测试数据中。

| 工具 | 核验方式 | 结果与限制 |
| --- | --- | --- |
| Claude Code、Codex、Antigravity、T3 Code | 本机已有日志，只读 | 四种都识别到提问和回复。T3 里的 Claude Code 和 Codex 由各自开关控制，其余支持的提供方由 T3 开关控制 |
| WorkBuddy 5.13.1 | Mac 包内程序 2.185.0，隔离入库 | 数字毫秒时间会被旧版跳过，修复后问答齐全。未登录桌面账号验证每种工作模式 |
| CodeBuddy Code 2.191.3 | 隔离入库 | 与 WorkBuddy 共用时间解析，修复后问答齐全 |
| Copilot CLI 1.0.126 | 隔离入库 | 修复带父任务标识的主任务提问漏记 |
| Gemini CLI 0.73.0 | 隔离入库 | 排除自动生成的启动上下文，保留真实提问 |
| OpenCode 1.19.6、Droid 1.34.0、Qwen Code 0.30.1 | 隔离入库 | 三种都保存了提问和回复 |
| Cursor 3.32.10 | 本机只读、虚构数据入库 | 能识别提问、最终回复，重复扫描新增零条。只读当前分支，跳过子任务和未完成的末轮回复 |
| 千问办公 2.6.2 | 核对 Mac 应用包、[桌面库](https://github.com/stevensilu/ai-project-finder/blob/main/desktop_sources.py)和[引擎日志](https://github.com/MatsuriMW/obsidian-agent-deck/blob/main/src/drivers/qwenwork.js)，用虚构问答分别测试 | 优先用桌面库中的消息，跳过已删除的任务和外部转发。没有桌面库时读取引擎的 SQLite 或旧版 JSONL |
| VS Code Copilot Chat | 使用微软的[写入代码](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/chat/common/model/chatSessionOperationLog.ts)和模拟的聊天对象生成增量日志 | 还原当前版本的提问和回复，也验证了旧版 JSON 文件。没有登录 GitHub 发送消息 |
| TRAE CN 3.4.36 | 核对应用包与[本地存储说明](https://www.agentsview.io/docs/configuration/)，虚构 SQLite 数据 | 旧式会话列表里有逐条正文才能记。只留下索引或加密库时，设置页提示没有可读取的正文 |
| 豆包工作 | 根据[本地缓存读取样例](https://github.com/stevensilu/ai-project-finder/blob/main/desktop_sources.py)构造 Chromium 数据，用 V8 和 LevelDB 写入 | 验证压缩数据、修改、删除和时间过滤。[部分版本只留标题](https://github.com/MatsuriMW/obsidian-agent-deck/blob/main/src/adapters/doubaowork-sessions.js)，不能据此还原问答 |

新增五款一起通过插件和独立的 Tacit 数据库核对。先全部关闭，新增零条。重新开启后，五款各保存一条关闭前生成的虚构问答，最近记录时间均可查。再扫一次没有新增。关闭期间、损坏日志和只有标题的用例见[桌面会话回归测试](../plugins/agent-sessions/desktop.test.ts)。

隔离测试先关 WorkBuddy，另外六种各存一条。重新开启后补进一条关闭之前生成的问答，第三次扫描新增零条。单独的回归用例检查关闭期间的消息在恢复和历史导入时都被跳过，待发重试也按工具暂停。用例见 [WorkBuddy](../plugins/agent-sessions/workbuddy.test.ts)、[OpenCode](../plugins/agent-sessions/opencode.test.ts) 和[重试队列](../hub/test/session-checkpoint.test.ts)。

## 现场核对 WorkBuddy

1. 用包含修复的 Mac 版本打开 **设置 › 记录 › AI 会话**。确认总开关和 WorkBuddy 都打开，点 **运行**。这一轮会尝试补读原记录范围内最近七天仍在本机的日志。
2. 如果没有新增，用 WorkBuddy 发一条无敏感内容、方便搜索的测试提问。等回复结束并让会话空闲几分钟，再运行一次。查看 WorkBuddy 那一行的最近记录时间，在时间线核对同一个提问和回复。
3. 若仍未出现，先区分未找到会话、等候保存和读取异常。记录客户端版本、操作时间和界面状态即可，不需要提供对话正文。没有提醒也不能排除漏记，尤其是纯终端工具和未开启屏幕记录的环境。

本次没有访问报告问题的那台电脑。已复现的时间解析问题可以造成相同现象，该设备仍需用新版核对。
