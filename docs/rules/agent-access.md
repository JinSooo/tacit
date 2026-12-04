---
description: AI 工具接入、MCP、搜索、Agent 验收的已确认产品规则
trigger: glob
globs: "hub/src/agent*.ts, hub/src/agent-cli/**, hub/src/record-search.ts, hub/src/record-fts.ts, hub/src/record-quote.ts, hub/src/summary-search.ts, plugins/agent-sessions/**, packages/record/agent-tools.ts, packages/record/generate-agent-tools.ts, scripts/agent-*.ts, scripts/accuracy-evidence*.ts, scripts/performance-*, collector/Sources/Collector/Viewer/AuditPage.swift, collector/Sources/CollectorCore/AgentTools*.swift, windows/src/SearchPage.tsx"
paths:
  - "hub/src/agent*.ts"
  - "hub/src/agent-cli/**"
  - "hub/src/record-search.ts"
  - "hub/src/record-fts.ts"
  - "hub/src/record-quote.ts"
  - "hub/src/summary-search.ts"
  - "plugins/agent-sessions/**"
  - "packages/record/agent-tools.ts"
  - "packages/record/generate-agent-tools.ts"
  - "scripts/agent-*.ts"
  - "scripts/accuracy-evidence*.ts"
  - "scripts/performance-*"
  - "collector/Sources/Collector/Viewer/AuditPage.swift"
  - "collector/Sources/CollectorCore/AgentTools*.swift"
  - "windows/src/SearchPage.tsx"
---

# AI 工具接入、搜索与验收

- 桌面端查找原文时，可以只给起止日期和来源，不要求记住原词。从公开原文引用一句话，要带来源、时间、原记录和所选版本，当前后台复核后才能复制。管理员在原文里看到的 AI 读取历史限于现有审计能证实的搜索结果和原文请求。（2026-12-02 用户确认）
- 项目内已有明确替代关系的决定，可以从当前决定回看直接上一版及两次能公开核对的原话。按实际发言时间展示，原因只用原话明确说出的内容，不额外调用模型。（2026-12-02 用户确认）
- Agent 指标目标：准确率 ≥ 18/24，每次验收用新日期的数据另出题，不复用调优用过的题；搜索空结果只作观察，验收看逐条核对出的漏找（记录里有却没搜到）≤ 1/10；利用率暂只报告。统计默认排除评测和发布检查工具的调用。（2026-11-16 确认，2026-11-19 Claude 按实测修订，原“搜索空结果 ≤ 15%”和固定题集撤下；2026-11-22 起只作观察，不拦发布）
- Agent 盲测分开报告是否找到出题时指定的原文版本、实际引用能否证明答案。出题时将已知的等价依据一并列入。未预列的原文同样可作证，每个答案字段都要有读过的原话支持。最终决定以有效确认作证，实测结果以完成记录作证。历史成绩保留原评分口径。（2026-12-03 用户确认）
- 采集端开销按状态验收：没人用（键鼠空闲满 5 分钟）时采集端自身 < 单核 0.5%，有人用时 < 3%；转写按每小时音频的 CPU 秒单独报告；内存按 95 分位 < 300 MB。原“全天平均 < 3%”和锁屏 10 分钟项撤下。成本按实际价格折算成每天金额。口径和修订原因见 `docs/design.md` 第 11 节。（2026-11-19 Claude 决定，用户同意；2026-11-22 起只作观察，不拦发布）答案与任一可接受说法意思一致就算对：60 字以内且包含原话的直接判对，其余由不带工具的独立模型比对意思，罗列多种说法碰运气不算对；结果文件保留 Agent 原答案和判定理由供核对。（2026-11-18 用户确认）
- Agent 以读取为主，每次读取留审计记录。唯一的写入工具是往 History 追加记录（例如用户在 Claude / Codex 里说"把这些 Notion 页面存进来"）：只在用户明确要求时调用，只追加、不改不删；同一外部条目重复写入去重，内容变了挂修正记录；写入前拦密钥；每次写入留审计并标注是哪个 Agent 写的。（2026-11-09 确认）Agent 搜索时线程、项目排在原始记录前面（2026-11-12 确认）。
- 项目进展只给当前项目的简略版，预算 800 token（2026-11-27 起不在设置里开放）；这是长度预算，不是按记录量计算的推荐值。生活类内容不出现在项目进展里。会话所在的仓库目录只用来提名候选项目，线程是否属于该项目、是工作还是生活由模型判断，判为生活的线程不挂项目；在候选项目的仓库里做的学习（课程、练习、笔记放在仓库里）算工作、挂这个项目，和项目无关的学习与阅读仍算生活（2026-11-12 确认）；项目进展只放进行中的线程和 3 天内有活动的暂停线程，更早的靠 Agent 用 search / get 查。（2026-11-08 确认）
- 项目进展取自当前项目的事项摘要。预算、只给当前项目、生活类不给等规则不变。（2026-11-17 确认）
- 未识别出项目时项目进展为空，Agent 仍可用 search / get 等查询。（2026-11-17 确认）
- 会话开始时不再自动带入，项目进展改由 AI 主动查（2026-11-27 用户确认，起因是钩子每次往对话里塞一段可能已过时的摘要，这段话又被 Tacit 自己读回会话记录，容易成脏数据）：MCP 提供 `project` 工具，AI 传工作目录拿到当前项目的进展（内容和预算同上），MCP 说明里提示 AI 在仓库里开始干活时先查一次。连接 Claude Code、Codex、Antigravity 只登记 MCP；连接、断开和升级时删掉任何一份 Tacit 以前写入的会话开始钩子，其他钩子不动；删不掉的旧钩子调用到 Tacit 时什么都不输出。为它做的离线缓存一并撤下，留在磁盘上的旧缓存在下次查询时删掉。代价是 AI 不一定每次都查，用运行记录里的“查看项目进展”观察。
- 本系统不写 `AGENTS.md` 和记忆文件，只能建议用户写。（原文未注明日期）
- 接入更多 AI 工具（2026-11-27 用户确认方案，Claude 定细则）：读会话和接查询分开算。读会话进时间线：每个工具一个读取器，来源名沿用 `<工具>.session`（如 `opencode.session`），工具清单只在 `packages/record/agent-tools.ts` 一处登记，四端由它生成；读取器只读不写，读不出逐条时刻或分不清谁在说话的工具不读，只接查询；没能真机验证的按上游源码实现，格式对不上时照常出“会话格式可能已变化”的提示。第一批读会话：Antigravity（真机验证）、OpenCode、CodeBuddy、WorkBuddy、Copilot CLI、Droid、Qwen Code、Gemini CLI；Kimi（逐条时刻未核实）和 Cursor 只接查询。接查询（MCP）：自带自动连接只做在这台 Mac 上真机验证过的工具（Claude Code、Codex、Claude Desktop、Antigravity）；其余工具在“其他 AI 工具”里给标准 MCP 配置，由用户自己填，Tacit 不检测、不写它们的配置；通用入口按客户端自报的名字记审计（2026-11-27 用户确认，替代同日的逐工具接入方法弹窗）。由其他程序托管的会话目录（例如 T3 托管的 Antigravity）不读。
- 搜索按空白拆分关键词，全部匹配；词内保持原短语匹配。AI 查询与追加使用独立受限令牌，不能用于删除或设置管理；这不构成本机同用户恶意程序的权限隔离。（2026-11-13 确认）
- Agent 搜索的原始记录里，AI 会话、聊天、录音等主体来源排在屏幕、浏览器、应用骨架记录之前，每条附约 120 字命中原文；事项可按有效未决事实命中并列出最新 3 条。项目进展在每个事项一句话后附最新 2 条有效未决（每条至多 60 字），预算不变，超出仍先舍弃最旧事项。（2026-11-18 Claude 决定）
- 项目进展沿用 800 token 估算预算，标注摘要截至时间和待更新状态；事实按时间、范围、用户确认与实施依据判断，不仅凭日期覆盖。Agent 可主动读取依据原文并续读长记录。（2026-11-13 确认）
- 项目里有归属明确、还没写进摘要的公开工作记录时，查当前进展要能发现它，并沿依据读到原话；只有旧摘要时，不能把它当作项目的最新决定。（2026-11-30 用户确认，起因是暂停发布的会议已经入库，Agent 却依据旧排期回答会照常发布。）
- AI 读取审计补记会话、所在项目和搜索词，用来统计 Agent 一侧的利用率、命中率和准确率。搜索词脱敏截断后只存本机，和运行记录正文同规则：删除任一原始记录时清空，7 天后过期。（2026-11-16 确认）
