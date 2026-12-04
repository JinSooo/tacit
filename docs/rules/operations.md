---
description: 删除最近记录、重点标记、备份、密钥、日志、诊断的已确认产品规则
trigger: glob
globs: "hub/src/backup.ts, hub/src/incremental-backup.ts, hub/src/history-*.ts, hub/src/operation-*.ts, hub/src/diagnostic*.ts, hub/src/runtime-log.ts, hub/src/log-*.ts, hub/src/status.ts, hub/src/security-audit.ts, hub/src/quote-marks.ts, hub/src/secrets/**, hub/src/net/**, hub/src/distill/segment-exclusion.ts, hub/src/devices/summary-exclusions.ts, collector/Sources/CollectorCore/SecurityCLI.swift, collector/Sources/CollectorCore/Diagnostic*.swift, collector/Sources/CollectorCore/OperationRecorder.swift, collector/Sources/Collector/Viewer/DataBackupSettings.swift, collector/Sources/Collector/Viewer/IncrementalBackupSettings.swift, collector/Sources/Collector/Viewer/HistoryVerificationSettings.swift, collector/Sources/Collector/Viewer/DiagnosticSettings.swift, collector/Sources/Collector/Viewer/OperationReportSheet.swift, collector/Sources/Collector/Viewer/RuntimePage.swift, collector/Sources/Collector/Viewer/RecentDeletionSheet.swift, collector/Sources/Collector/Viewer/QuoteMarks.swift, collector/Sources/Collector/Viewer/SpaceCleanupSettings.swift, windows/src/RecentDeletionButton.tsx, windows/src/QuoteMarkAction.tsx, windows/src/SettingsMaintenance.tsx, windows/src/SettingsIncrementalBackup.tsx, windows/src/SettingsHistoryBackup.tsx, windows/src/SettingsRunLog.tsx, web/src/status-view.tsx"
paths:
  - "hub/src/backup.ts"
  - "hub/src/incremental-backup.ts"
  - "hub/src/history-*.ts"
  - "hub/src/operation-*.ts"
  - "hub/src/diagnostic*.ts"
  - "hub/src/runtime-log.ts"
  - "hub/src/log-*.ts"
  - "hub/src/status.ts"
  - "hub/src/security-audit.ts"
  - "hub/src/quote-marks.ts"
  - "hub/src/secrets/**"
  - "hub/src/net/**"
  - "hub/src/distill/segment-exclusion.ts"
  - "hub/src/devices/summary-exclusions.ts"
  - "collector/Sources/CollectorCore/SecurityCLI.swift"
  - "collector/Sources/CollectorCore/Diagnostic*.swift"
  - "collector/Sources/CollectorCore/OperationRecorder.swift"
  - "collector/Sources/Collector/Viewer/DataBackupSettings.swift"
  - "collector/Sources/Collector/Viewer/IncrementalBackupSettings.swift"
  - "collector/Sources/Collector/Viewer/HistoryVerificationSettings.swift"
  - "collector/Sources/Collector/Viewer/DiagnosticSettings.swift"
  - "collector/Sources/Collector/Viewer/OperationReportSheet.swift"
  - "collector/Sources/Collector/Viewer/RuntimePage.swift"
  - "collector/Sources/Collector/Viewer/RecentDeletionSheet.swift"
  - "collector/Sources/Collector/Viewer/QuoteMarks.swift"
  - "collector/Sources/Collector/Viewer/SpaceCleanupSettings.swift"
  - "windows/src/RecentDeletionButton.tsx"
  - "windows/src/QuoteMarkAction.tsx"
  - "windows/src/SettingsMaintenance.tsx"
  - "windows/src/SettingsIncrementalBackup.tsx"
  - "windows/src/SettingsHistoryBackup.tsx"
  - "windows/src/SettingsRunLog.tsx"
  - "web/src/status-view.tsx"
---

# 备份、删除、密钥、日志与诊断

- 后续产品工作按这个顺序排（2026-12-03）：一是事后隐私止损，支持按时间范围删除最近记录或让一段内容退出整理，并连带撤下受影响的摘要和缓存；二是给重要原话留下可检索的重点标记并能回到原始记录；三是完成加密增量备份和一键换机恢复。第一批先交付隐私入口和检索观测。备份独立实施，范围以本节后续确认的换机规则为准。
- 第一批一起做最近时间段的事后删除和 Agent 搜索漏找观测。保留关键词查询的筛选条件供本机核对，查到当时已入库的目标原文才计漏找。（2026-12-03 用户选择第一批）
- 用户可以让一段退出整理。保留原文及其原有读取权限，撤下依赖这段原文的摘要，并在以后的整理中排除这些原文。（2026-12-03 用户确认）
- Mac 和 Windows 可将选中的公开原话标为重点，从搜索回到所选版本。原文删除或转私密时撤下重点标记。（2026-12-03 用户确认）
- 加密增量备份保存在用户选择的位置。换机时从桌面选择备份，用单独保存的密钥恢复到空库。原声沿用单独备份。（2026-12-03 用户确认）
- 桌面维护页可在本机只读核验已有文字备份，用记录数和首末日期帮助用户辨认是哪一份。原声需另行备份。（2026-12-02 用户确认）
- 数据库迁移备份只在迁移失败时保留，成功且完整性检查通过后移除；当前旧数据库副本在安装验证成功后清理。AI 工具连接配置每个文件只保留最新一份回滚备份。（2026-11-13 用户授权决定）
- 音频加密密钥和数据库密钥一样只经 `/usr/bin/security` 读写：自签名 app 每次重新构建都算新程序，直接用钥匙串 API 会每次重装都弹授权框、没人点时录音线程卡住。代价是本机任何程序调用 `security` 都能拿到这两个密钥，用户接受。（2026-11-09 确认）
- 客户端提供维护入口：立即同步全部、重新导入最近 7 天、导入全部历史、整理启用前的历史。全部历史可以导入（可搜索、可被 Agent 查询），但提炼只按用户选定的日期范围做，默认最近 30 天。（2026-11-09 确认）
- 中枢状态放在中枢网页的"状态"页（运行情况、监听地址、库大小、各来源和设备的记录数与最近入库、提炼进度和错误、当天模型用量、转写队列），Mac 客户端设置页给入口。（2026-11-09 确认）
- 运行记录统一展示模型整理、AI 工具读取与后台运行。模型调用输入、输出和项目进展正文在本机加密保存 7 天；普通查询保留元数据，查看链接指向当前内容。删除任一原始记录时，同事务清空所有现存运行记录正文，保留无内容元数据；修正保留历史快照。快照保存失败只阻止该次模型整理，采集和普通查询继续。CLI 显示交给命令的内容，不声称能观察其内部完整请求。（2026-11-13 确认）
- 操作回溯由用户自己的中枢保存。运行元数据最长保留 30 天，敏感快照沿用 7 天。报告问题时由用户选范围、预览并决定是否分享，官方不接收遥测。只有因果链上有证据且尚未恢复的失败才可作为原因；缺事件、进程中断或外部工具不可见时要标明证据边界。（2026-12-03 用户确认）
- 排查一段时间为什么没有记录时，管理员应能在中枢看到每台设备当时观测到的暂停、恢复、数据源开关及权限状态。保留观测时间，区分时段开始前的最后一次观测和时段内变化。设备离线或停止运行期间没有观察到的权限变化，发生时间保留为未知。（2026-12-03 用户确认）
- 故障与排障（2026-11-19 Claude 决定，用户授权自行决定）：后台起不来时，时间线顶部那一行写明原因并给“打开日志文件夹”；钥匙串里找不到数据库密钥而记录库已存在时，不再生成新密钥，提示用密钥备份恢复。维护里有“复制诊断信息”：本机生成、先预览再由用户复制，后台挂掉也能用，只含版本、各组件状态、计数和固定错误码，不含记录内容、标题、搜索词、项目名和错误原文，不自动上传；面向用户的排障说明在 `docs/zh/troubleshooting.md`。日志、模型用量、运行记录和手动整理里的错误只存固定错误类别，排障细节只进 7 天加密快照，随过期和删除一起清。
- 后台联网跟随系统代理（2026-11-27 Claude 决定，用户同意，起因是只开“系统代理”的用户整理、语音模型下载全部连不上，实测打包的 Bun 不读系统代理）：后台自己的外网请求和它调用的 Claude Code / Codex 按“显式环境变量 > 安装时登录终端里的代理 > macOS 系统代理（HTTP/HTTPS，30 秒内跟上变化）”取代理；本机、局域网、私网地址和系统代理例外始终直连；PAC 自动代理暂不支持。
- 诊断信息里同一事件（除时间外都相同）合成一行并计次，整理步骤的错误也带上（2026-11-25，起因是信箱错误每 5 秒一条挤掉了别的事件）。
