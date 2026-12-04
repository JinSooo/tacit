---
description: 屏幕、微信、AI 会话和插件采集的已确认产品规则
trigger: glob
globs: "collector/Sources/Collector/AXReader.swift, collector/Sources/Collector/OCRReader.swift, collector/Sources/Collector/DataSource.swift, collector/Sources/Collector/WeChat*.swift, collector/Sources/Collector/CollectorUpload.swift, collector/Sources/Collector/CaptureStatePublishing.swift, collector/Sources/CollectorCore/DataSource*.swift, collector/Sources/CollectorCore/Segmenter.swift, collector/Sources/CollectorCore/Policy.swift, collector/Sources/CollectorCore/RecordRedaction.swift, collector/Sources/CollectorCore/WeChat*.swift, collector/Sources/CollectorCore/ChatName*.swift, collector/Sources/AudioStore/OutboxStore.swift, plugins/**, hub/src/plugin*.ts, hub/src/run-plugin.ts, hub/src/redact.ts, hub/src/chat*.ts, examples/**, windows/src-tauri/src/capture*.rs, windows/src-tauri/src/segmenter.rs, windows/src-tauri/src/policy.rs, windows/src-tauri/src/redaction.rs, windows/src-tauri/src/screen_text/**, windows/src-tauri/src/wechat/**, windows/src-tauri/src/outbox.rs, windows/src-tauri/src/plugins.rs, windows/src-tauri/src/plugin_io.rs, windows/src-tauri/src/extension_sources.rs"
paths:
  - "collector/Sources/Collector/AXReader.swift"
  - "collector/Sources/Collector/OCRReader.swift"
  - "collector/Sources/Collector/DataSource.swift"
  - "collector/Sources/Collector/WeChat*.swift"
  - "collector/Sources/Collector/CollectorUpload.swift"
  - "collector/Sources/Collector/CaptureStatePublishing.swift"
  - "collector/Sources/CollectorCore/DataSource*.swift"
  - "collector/Sources/CollectorCore/Segmenter.swift"
  - "collector/Sources/CollectorCore/Policy.swift"
  - "collector/Sources/CollectorCore/RecordRedaction.swift"
  - "collector/Sources/CollectorCore/WeChat*.swift"
  - "collector/Sources/CollectorCore/ChatName*.swift"
  - "collector/Sources/AudioStore/OutboxStore.swift"
  - "plugins/**"
  - "hub/src/plugin*.ts"
  - "hub/src/run-plugin.ts"
  - "hub/src/redact.ts"
  - "hub/src/chat*.ts"
  - "examples/**"
  - "windows/src-tauri/src/capture*.rs"
  - "windows/src-tauri/src/segmenter.rs"
  - "windows/src-tauri/src/policy.rs"
  - "windows/src-tauri/src/redaction.rs"
  - "windows/src-tauri/src/screen_text/**"
  - "windows/src-tauri/src/wechat/**"
  - "windows/src-tauri/src/outbox.rs"
  - "windows/src-tauri/src/plugins.rs"
  - "windows/src-tauri/src/plugin_io.rs"
  - "windows/src-tauri/src/extension_sources.rs"
---

# 屏幕、微信、AI 会话与插件采集

- 已有专门来源的应用（Claude、Codex、微信），屏幕只记应用、标题、时长，不存正文。（2026-11-16 确认）
- AI 会话（Claude Code、Codex）在会话安静满 3 分钟，或一批里最早的内容已等满 15 分钟时就上传，不再等整点那一小时结束，最晚约 20 分钟进时间线草稿。只有 AI 回复、没有用户输入的后续批次算上一条输入那一轮的延续，在每条输入最多 30 分钟之内接着计在场时间；自动续跑仍计 0。（2026-11-21 Claude 决定，用户同意）
- 浏览器同一站点连续访问合并成一条，只对新记录生效。（2026-11-16 确认）
- 屏幕切到别的窗口不足 15 秒又切回来，算原窗口同一段，不拆成两条；只对新记录生效。（2026-11-18 Claude 决定）
- History 记录的粒度是活动片段，不是每次界面变化。记录写入后不再修改。（原文未注明日期）
- 用户可以手动补写 History。手机上的补写、修正和桌面快捷入口 2026-11-22 撤下：配对以来一条都没用过。（原文未注明日期，2026-11-22 Claude 调整）
- 采集端负责所有读取并持有系统权限；中枢只接收数据，不申请系统权限。（原文未注明日期）
- 数据源（屏幕、OCR、录音、微信和各插件）按同一接口注册，可插拔；每个数据源有单独开关，停用后不读取、不申请它的权限。设置页统一显示权限状态、授权、上次运行和立即运行。（2026-11-09 确认）
- 微信做两条路线：读微信窗口（辅助功能 / OCR）解析出对话，以及导入微信导出的聊天文件。不解密本地聊天库。（2026-11-10 确认）读窗口做成"微信对话"数据源，默认关闭，开启后按会话拆成消息；开着时通用 OCR 不再读微信，没开时通用 OCR 也去掉左侧会话列表。识字把聊天名读错一两个字时，以“同一条消息出现在两个相近名字下”为准合成一个聊天，只读主窗口，单字标题要在会话列表里对得上才算（2026-11-26 用户确认，起因是一个聊天 14 天里被读成 4 种名字、同一条消息存了几遍，图片查看器里的图标被认成“品”“凹”这类聊天名）。
- 读微信窗口时，消息日期不能确定就等下一次能看到完整时间再记。Mac 群名优先用当前选中会话行与聊天标题核对，避免把识字错别字当成群名。（2026-12-01 用户确认）
- 微信漏读（2026-12-04 用户确认修，Claude 定做法）：时间分隔滚出屏幕后，能和同一聊天之前读到的内容接上就沿用那条分隔，接不上仍等下一次。Mac 直接读微信提供给读屏软件的文字，微信不在最前面时也记正打开的聊天；没点开的聊天不记，输入框草稿从不读，读不到时退回截图识字。分不清是谁说的先不记，等看得见时再补。
- Mac 和 Windows 的「微信对话」由官方随应用提供，用户从「添加数据源」选中后才出现在日常列表并开始采集。已经开启的人升级后继续记录，保留原来源和历史。添加后可以暂时关闭，再从列表开启。窗口读取和隐私过滤由采集端把关，微信的群名、气泡和消息时间由各端的原生适配处理。（2026-12-01 用户确认）
- Mac 的「添加数据源」重新开放从本地目录安装文件读取插件。用户可以把公开协议和虚构的导出样例交给自己的 AI，在 Tacit 仓库外编写插件。（2026-12-01 用户确认）
- Windows 的本地文件插件与 Mac 共用清单、安装确认、启停和读取进度。插件单独按 Windows 实际运行环境验证，只有用户启用的插件才计入来源数。（2026-12-02 用户确认）
- 第三方插件安装前按清单生成配置表单，展示权限和拟读取的路径。用户确认后安装，默认停用。插件只读代码快照、自己的游标和用户选定的文件或目录，不联网、不写文件、不启动子进程，隔离不可用时拒绝运行。所有插件记录统一过黑名单、密钥拦截与格式校验，内置来源沿用现有能力。卸载时可保留记录或走真删流程。既有 Git 来源记录并展示固定提交与内容快照，更新需重新确认预览。转写、说话人识别、OCR 等处理器也可替换引擎。（2026-11-10、2026-11-13 确认）
- Mac 待发送记录磁盘上限 1 GiB，超出时丢最旧的，丢弃数显示在状态页；宁可丢最旧的待发送记录也不写满磁盘。状态页的转写队列取本机采集端的状态，标为“本机”。（2026-11-19 Claude 决定）
